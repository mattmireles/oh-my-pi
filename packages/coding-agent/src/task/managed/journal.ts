/**
 * The managed root's phase journal (Plan 079 Phase 4 §2–3): the durable record of which attempts
 * claimed which plan rows, how each settled, and which commit consumed the phase.
 *
 * Entries are session custom entries of the root session, so they survive a restart; the folded
 * state is rebuilt from them when a store attaches. A row is keyed by (phase digest, ordinal) and
 * its attempts by generation. Only a terminal failed, cancelled or abandoned attempt may be replaced
 * (a fresh attempt at the next generation); a late settlement of any attempt that already ended is
 * ignored. An attempt left unsettled by a dead process is `unknown`: it neither covers its row nor
 * may be replaced, and the phase pauses until the owner ends it.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { ManagedRoutingError } from "./policy";
import type { ManagedPhaseBinding, ManagedRouteAuthorization, ServedRoute, SettlementState } from "./types";

/** `customType` of every journal entry in the root session. */
export const MANAGED_JOURNAL_TYPE = "managed-routing";

/** The part of the session manager the journal persists through. */
export interface JournalStore {
	appendCustomEntry(customType: string, data?: unknown): string;
	getEntries(): readonly unknown[];
}

export type AttemptState = "active" | "unknown" | SettlementState;

/** A settled attempt may be replaced only in these states. */
const REPLACEABLE: Readonly<Record<string, true>> = { failed: true, cancelled: true, abandoned: true };

export interface ManagedAttempt {
	id: string;
	/** Journal key of the phase: worktree, plan path, phase number and assignment digest. */
	phase: string;
	digest: string;
	ordinals: number[];
	generation: number;
	/** Parent tool call and item: the attempt's identity, never the reusable agent name. */
	call: string;
	item: string;
	/** The child session, once known. */
	child?: string;
	/** Full provider route and exact level the policy authorized. */
	route: string;
	level?: string;
	pool: string | null;
	holds: string[];
	spent: boolean;
	state: AttemptState;
	served?: ServedRoute | null;
	reason?: string;
}

export interface AttemptSettlement {
	state: SettlementState;
	served?: ServedRoute | null;
	child?: string;
	reason?: string;
}

export type PhaseCoverage = { ok: true; served: ServedRoute[] } | { ok: false; reason: string };

/**
 * One selected path of a commit as the commit must leave it, by content digest (never the content), so a
 * restart can recognize the commit without the draft. `mode: null` = the selection deletes the path;
 * `digest: null` with a mode = compare the mode only (a submodule gitlink has no blob).
 */
export interface IntentPath {
	path: string;
	mode: string | null;
	digest: string | null;
}

/** A single-use record that one commit is about to consume a phase. */
export interface ConsumptionIntent {
	id: string;
	phase: string;
	fingerprint: string;
	/** HEAD the commit is built on (`null`: unborn branch). */
	baseHead: string | null;
	subject: string;
	/** The exact `Model-Route:` lines the commit carries. */
	trailers: string[];
	paths: IntentPath[];
	outcome: "pending" | "no-write" | "committed";
	sha?: string;
}

export interface IntentRequest {
	fingerprint: string;
	baseHead: string | null;
	subject: string;
	trailers: string[];
	paths: IntentPath[];
}

export type IntentClose = { outcome: "no-write" } | { outcome: "committed"; sha: string };

/** Journal key of a bound phase. */
export function phaseKey(binding: Pick<ManagedPhaseBinding, "cwd" | "path" | "phase" | "digest">): string {
	return [binding.cwd, binding.path, String(binding.phase), binding.digest].join("\0");
}

export class ManagedJournal {
	#store: JournalStore | undefined;
	readonly #attempts = new Map<string, ManagedAttempt>();
	/** Attempts of rows, oldest generation first, keyed `<phase>\0<ordinal>`. */
	readonly #rows = new Map<string, ManagedAttempt[]>();
	readonly #intents = new Map<string, ConsumptionIntent>();
	/** Intent ids per phase, oldest first. */
	readonly #phaseIntents = new Map<string, string[]>();
	/** Attempts created by this process: only these can still be running. */
	readonly #live = new Set<string>();

	constructor(store?: JournalStore) {
		if (store) this.attach(store);
	}

	/** Persist through `store` from now on, first folding in the entries it already holds. */
	attach(store: JournalStore): void {
		this.#store = store;
		this.#attempts.clear();
		this.#rows.clear();
		this.#intents.clear();
		this.#phaseIntents.clear();
		this.#live.clear();
		for (const entry of store.getEntries()) {
			if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== MANAGED_JOURNAL_TYPE) continue;
			if (isRecord(entry.data)) this.#apply(entry.data);
		}
	}

	#record(data: Record<string, unknown>): void {
		this.#apply(data);
		this.#store?.appendCustomEntry(MANAGED_JOURNAL_TYPE, data);
	}

	#apply(data: Record<string, unknown>): void {
		switch (data.k) {
			case "attempt": {
				// Folded state is detached from the stored entry, which must stay as it was written.
				const attempt = structuredClone(data.attempt as ManagedAttempt);
				this.#attempts.set(attempt.id, attempt);
				for (const ordinal of attempt.ordinals) {
					const key = `${attempt.phase}\0${ordinal}`;
					const list = this.#rows.get(key);
					if (list) list.push(attempt);
					else this.#rows.set(key, [attempt]);
				}
				return;
			}
			case "spent": {
				const attempt = this.#attempts.get(String(data.id));
				if (attempt) attempt.spent = true;
				return;
			}
			case "settle": {
				const attempt = this.#attempts.get(String(data.id));
				if (!attempt) return;
				attempt.state = data.state as SettlementState;
				if (data.served !== undefined) attempt.served = data.served as ServedRoute | null;
				if (typeof data.child === "string") attempt.child = data.child;
				if (typeof data.reason === "string") attempt.reason = data.reason;
				return;
			}
			case "intent": {
				const intent = structuredClone(data.intent as ConsumptionIntent);
				this.#intents.set(intent.id, intent);
				const list = this.#phaseIntents.get(intent.phase);
				if (list) list.push(intent.id);
				else this.#phaseIntents.set(intent.phase, [intent.id]);
				return;
			}
			case "intent-closed": {
				const intent = this.#intents.get(String(data.id));
				if (!intent) return;
				intent.outcome = data.outcome as "no-write" | "committed";
				if (typeof data.sha === "string") intent.sha = data.sha;
				return;
			}
		}
	}

	#stateOf(attempt: ManagedAttempt): AttemptState {
		return attempt.state === "active" && !this.#live.has(attempt.id) ? "unknown" : attempt.state;
	}

	#latest(phase: string, ordinal: number): ManagedAttempt | undefined {
		return this.#rows.get(`${phase}\0${ordinal}`)?.at(-1);
	}

	/** Snapshot of an attempt, with the state a restart would read. */
	attempt(id: string): ManagedAttempt | undefined {
		const attempt = this.#attempts.get(id);
		return attempt ? { ...attempt, state: this.#stateOf(attempt) } : undefined;
	}

	/** Generation a fresh attempt claiming `rows` would take: one past the newest of any of them. */
	generationFor(binding: ManagedPhaseBinding, rows: readonly number[]): number {
		const phase = phaseKey(binding);
		return 1 + Math.max(0, ...rows.map(ordinal => this.#latest(phase, ordinal)?.generation ?? 0));
	}

	/**
	 * The claimed rows of `binding` as the journal knows them after a restart or reopening: every
	 * row whose newest attempt is not a replaceable ended one. `pause` explains why new row work must
	 * wait (an attempt of a dead process has an unknown outcome).
	 */
	restore(binding: ManagedPhaseBinding): { claimed: number[]; pause: string | undefined } {
		const phase = phaseKey(binding);
		const claimed: number[] = [];
		let pause: string | undefined;
		for (const ordinal of binding.ordinals) {
			const latest = this.#latest(phase, ordinal);
			if (!latest) continue;
			const state = this.#stateOf(latest);
			if (Object.hasOwn(REPLACEABLE, state)) continue;
			claimed.push(ordinal);
			if (state === "unknown") {
				pause ??= `row ${ordinal} has an attempt (call ${latest.call}, item ${latest.item}) whose outcome is unknown after a restart; end the phase with end_plan_phase and begin it again`;
			}
		}
		return { claimed, pause };
	}

	/** Why new work on `rows` must wait, or undefined. */
	pauseReason(binding: ManagedPhaseBinding, rows: readonly number[]): string | undefined {
		const phase = phaseKey(binding);
		for (const ordinal of rows) {
			const latest = this.#latest(phase, ordinal);
			if (latest && this.#stateOf(latest) === "unknown") {
				return `row ${ordinal} has an attempt whose outcome is unknown after a restart; end the phase with end_plan_phase and begin it again`;
			}
		}
		return undefined;
	}

	/** Record a new attempt claiming `rows` under `authorization`; throws when a row's newest attempt cannot be replaced. */
	beginAttempt(args: {
		binding: ManagedPhaseBinding;
		rows: readonly number[];
		call: string;
		item: string;
		authorization: ManagedRouteAuthorization;
	}): ManagedAttempt {
		const { binding, rows, call, item, authorization } = args;
		const phase = phaseKey(binding);
		for (const ordinal of rows) {
			if (!binding.ordinals.includes(ordinal)) {
				throw new ManagedRoutingError(`Row ${ordinal} is not a row of phase ${binding.phase} of ${binding.path}.`);
			}
			const latest = this.#latest(phase, ordinal);
			if (!latest) continue;
			const state = this.#stateOf(latest);
			if (!Object.hasOwn(REPLACEABLE, state)) {
				throw new ManagedRoutingError(
					`Row ${ordinal} already has ${state === "unknown" || state === "active" ? `an ${state}` : `a ${state}`} attempt (call ${latest.call}, item ${latest.item}); only a failed, cancelled or abandoned attempt can be replaced.`,
				);
			}
		}
		const attempt: ManagedAttempt = {
			id: crypto.randomUUID(),
			phase,
			digest: binding.digest,
			ordinals: [...rows],
			generation: this.generationFor(binding, rows),
			call,
			item,
			route: authorization.route,
			...(authorization.level === undefined ? {} : { level: authorization.level }),
			pool: authorization.pool,
			holds: [...authorization.holds],
			spent: false,
			state: "active",
		};
		this.#record({ k: "attempt", attempt });
		this.#live.add(attempt.id);
		return { ...attempt };
	}

	/** The child may have spent from here on. */
	markSpent(id: string): void {
		const attempt = this.#attempts.get(id);
		if (attempt?.state === "active" && !attempt.spent) this.#record({ k: "spent", id });
	}

	/** Settle an attempt still active; a late settlement of an attempt that ended (or was replaced) changes nothing. */
	settle(id: string, settlement: AttemptSettlement): { applied: boolean; state: AttemptState } {
		const attempt = this.#attempts.get(id);
		if (!attempt) return { applied: false, state: "unknown" };
		if (attempt.state !== "active") return { applied: false, state: attempt.state };
		this.#record({
			k: "settle",
			id,
			state: settlement.state,
			...(settlement.served === undefined ? {} : { served: settlement.served }),
			...(settlement.child === undefined ? {} : { child: settlement.child }),
			...(settlement.reason === undefined ? {} : { reason: settlement.reason }),
		});
		this.#live.delete(id);
		return { applied: true, state: settlement.state };
	}

	/**
	 * Whether every row of `binding` is covered: its newest attempt is `verified`, and no attempt of
	 * the phase is still running (or unknown). `served` lists each distinct route and level that covered a row.
	 */
	coverage(binding: ManagedPhaseBinding): PhaseCoverage {
		const phase = phaseKey(binding);
		if (binding.ordinals.length === 0) {
			return { ok: false, reason: `phase ${binding.phase} of ${binding.path} has no assignment rows to verify` };
		}
		for (const ordinal of binding.ordinals) {
			const latest = this.#latest(phase, ordinal);
			if (!latest) continue;
			const state = this.#stateOf(latest);
			if (state === "active") {
				return {
					ok: false,
					reason: `row ${ordinal} is still running (active attempt: call ${latest.call}, item ${latest.item})`,
				};
			}
			if (state === "unknown") {
				return { ok: false, reason: `row ${ordinal} has an attempt whose outcome is unknown after a restart` };
			}
		}
		const served: ServedRoute[] = [];
		for (const ordinal of binding.ordinals) {
			const latest = this.#latest(phase, ordinal);
			if (!latest) {
				return { ok: false, reason: `row ${ordinal} has no verified settlement: no managed child ever claimed it` };
			}
			const state = this.#stateOf(latest);
			if (state !== "verified" || !latest.served) {
				return {
					ok: false,
					reason: `row ${ordinal} is ${state}, not verified${latest.reason ? `: ${latest.reason}` : ""}`,
				};
			}
			if (!served.some(entry => entry.route === latest.served!.route && entry.level === latest.served!.level)) {
				served.push(latest.served);
			}
		}
		return { ok: true, served };
	}

	/**
	 * End `binding`'s phase: every attempt still running or unknown becomes `abandoned` (late frames
	 * are then ignored). Returns those attempts as they stood, for settling their holds.
	 */
	endPhase(binding: ManagedPhaseBinding): ManagedAttempt[] {
		const phase = phaseKey(binding);
		const outstanding = [...this.#attempts.values()].filter(
			attempt => attempt.phase === phase && attempt.state === "active",
		);
		const snapshots = outstanding.map(attempt => ({ ...attempt }));
		for (const attempt of outstanding) {
			this.#record({ k: "settle", id: attempt.id, state: "abandoned", reason: "the phase was ended" });
			this.#live.delete(attempt.id);
		}
		return snapshots;
	}

	/** The intent of `binding`'s phase still awaiting its outcome, if any. */
	pendingIntent(binding: ManagedPhaseBinding): ConsumptionIntent | undefined {
		return this.#intentsOf(binding).find(intent => intent.outcome === "pending");
	}

	/** SHA of the commit that consumed `binding`'s phase, if one did. */
	consumedBy(binding: ManagedPhaseBinding): string | undefined {
		return this.#intentsOf(binding).find(intent => intent.outcome === "committed")?.sha;
	}

	#intentsOf(binding: ManagedPhaseBinding): ConsumptionIntent[] {
		return (this.#phaseIntents.get(phaseKey(binding)) ?? []).map(id => this.#intents.get(id)!);
	}

	/**
	 * Record the single-use intent of a commit about to consume the phase. Refuses (returns the reason)
	 * while another intent is pending or the phase was already consumed; the check and the write are
	 * one synchronous step, so of two racing commits at most one opens.
	 */
	openIntent(binding: ManagedPhaseBinding, request: IntentRequest): ConsumptionIntent | string {
		const consumed = this.consumedBy(binding);
		if (consumed) return `this phase was already consumed by commit ${consumed.slice(0, 10)}`;
		if (this.pendingIntent(binding)) return "another commit is already consuming this phase";
		const intent: ConsumptionIntent = {
			id: crypto.randomUUID(),
			phase: phaseKey(binding),
			fingerprint: request.fingerprint,
			baseHead: request.baseHead,
			subject: request.subject,
			trailers: [...request.trailers],
			paths: request.paths,
			outcome: "pending",
		};
		this.#record({ k: "intent", intent });
		return { ...intent };
	}

	/** Record how an intent ended: `no-write` frees the phase for a retry, `committed` consumes it for good. */
	closeIntent(id: string, close: IntentClose): void {
		this.#record({
			k: "intent-closed",
			id,
			outcome: close.outcome,
			...(close.outcome === "committed" ? { sha: close.sha } : {}),
		});
	}
}
