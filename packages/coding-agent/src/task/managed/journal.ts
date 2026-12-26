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
import type {
	ManagedHarness,
	ManagedLegacyCoverage,
	ManagedPhaseBinding,
	ManagedRouteAuthorization,
	ServedRoute,
	SettlementState,
} from "./types";

/** `customType` of every journal entry in the root session. */
export const MANAGED_JOURNAL_TYPE = "managed-routing";

/** The part of the session manager the journal persists through. */
export interface JournalStore {
	appendCustomEntry(customType: string, data?: unknown): string;
	getEntries(): readonly unknown[];
	/** Id of the transcript appends land in; a store that omits it never moves between transcripts. */
	getSessionId?(): string;
	/**
	 * Resolves once every appended entry is on disk and rejects when a write failed (a session manager
	 * latches its first write error and rethrows it here). A store that keeps nothing on disk omits it.
	 */
	flush?(): Promise<void>;
}

export type AttemptState = "active" | "unknown" | SettlementState;

/** What the owner does when attempts or holds of a worker that is not running here keep rows from being reused. */
export const REBIND_REMEDY =
	"call begin_plan_phase with rebind after confirming the old worker is gone, which abandons those holds and starts the next generation";

/** A settled attempt may be replaced only in these states. */
const REPLACEABLE: Readonly<Record<string, true>> = { failed: true, cancelled: true, abandoned: true };

export interface ManagedAttempt {
	id: string;
	/** Journal key of the phase: worktree, plan path, phase number and assignment digest. */
	phase: string;
	digest: string;
	/** Host-admitted MCP request digest when bound alongside a plan phase (`digest` holds `binding.digest`). */
	taskDigest?: string;
	ordinals: number[];
	generation: number;
	/** Parent tool call and item: the attempt's identity, never the reusable agent name. */
	call: string;
	item: string;
	/** Managed role/agent name recorded for execution-root review recovery. */
	agent?: string;
	/** The child session, once known. */
	child?: string;
	/** Child transcript file path (when known), retained for host-driven review recovery. */
	childTranscript?: string;
	/** The native registry identity reserved before execution, distinct from the served session id. */
	agentId?: string;
	/** Full provider route, harness and exact level the policy authorized. */
	harness?: ManagedHarness;
	route: string;
	level?: string;
	pool: string | null;
	holds: string[];
	spent: boolean;
	state: AttemptState;
	served?: ServedRoute | null;
	reason?: string;
	/** The grant sent to another Mac: the only authority that may end this attempt once it is `unknown`. */
	remote?: AttemptRemote;
}

/** Identity of the last grant an attempt sent to another Mac. */
export interface AttemptRemote {
	requestKey: string;
	digest: string;
	host: string;
}

export interface AttemptSettlement {
	state: SettlementState;
	served?: ServedRoute | null;
	child?: string;
	childTranscript?: string;
	reason?: string;
}

export type PhaseCoverage =
	| { ok: true; served: ServedRoute[]; legacy?: ManagedLegacyCoverage[] }
	| { ok: false; reason: string };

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
	/** Transcript the store was attached to: appends stop once the store moved to another one. */
	#sessionId: string | undefined;
	/** The bound phase per worktree, as the session last recorded it. */
	readonly #bindings = new Map<string, ManagedPhaseBinding>();
	/** An admitted plan-executing skill armed the root and nothing has disarmed it. */
	#armed = false;
	readonly #attempts = new Map<string, ManagedAttempt>();
	/** Attempts of rows, oldest generation first, keyed `<phase>\0<ordinal>`. */
	readonly #rows = new Map<string, ManagedAttempt[]>();
	readonly #intents = new Map<string, ConsumptionIntent>();
	/** Intent ids per phase, oldest first. */
	readonly #phaseIntents = new Map<string, string[]>();
	/** Phases where direct coordinator edits were observed (never cleared by rebind or restart). */
	readonly #coordinatorEdited = new Set<string>();
	/** Attempts created by this process: only these can still be running. */
	readonly #live = new Set<string>();

	constructor(store?: JournalStore) {
		if (store) this.attach(store);
	}

	/** Persist through `store` from now on, first folding in the entries it already holds. */
	attach(store: JournalStore): void {
		this.#store = store;
		this.#sessionId = store.getSessionId?.();
		this.#bindings.clear();
		this.#armed = false;
		this.#attempts.clear();
		this.#rows.clear();
		this.#intents.clear();
		this.#phaseIntents.clear();
		this.#coordinatorEdited.clear();
		this.#live.clear();
		for (const entry of store.getEntries()) {
			if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== MANAGED_JOURNAL_TYPE) continue;
			if (isRecord(entry.data)) this.#apply(entry.data);
		}
	}

	#record(data: Record<string, unknown>): void {
		this.#apply(data);
		// A store that moved to another transcript (`/new`, a session switch) before the root re-attached to
		// it must not receive this session's attempts and intents.
		if (this.#store?.getSessionId?.() !== this.#sessionId) return;
		this.#store?.appendCustomEntry(MANAGED_JOURNAL_TYPE, data);
	}

	#apply(data: Record<string, unknown>): void {
		switch (data.k) {
			case "bind": {
				const binding = structuredClone(data.binding as ManagedPhaseBinding);
				this.#bindings.set(binding.cwd, binding);
				return;
			}
			case "unbind":
				this.#bindings.delete(String(data.cwd));
				return;
			case "armed":
				this.#armed = data.value === true;
				return;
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
			case "child": {
				const attempt = this.#attempts.get(String(data.id));
				if (attempt) {
					attempt.agentId = String(data.agentId);
					attempt.child = String(data.child);
					if (typeof data.childTranscript === "string" && data.childTranscript.length > 0) {
						attempt.childTranscript = data.childTranscript;
					}
				}
				return;
			}
			case "remote": {
				const attempt = this.#attempts.get(String(data.id));
				if (attempt) attempt.remote = structuredClone(data.remote as AttemptRemote);
				return;
			}
			case "coordinator-edited":
				this.#coordinatorEdited.add(String(data.phase));
				return;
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
				if (typeof data.child === "string") attempt.child ??= data.child;
				if (typeof data.childTranscript === "string" && data.childTranscript.length > 0) {
					attempt.childTranscript ??= data.childTranscript;
				}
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

	/** The bound phase per worktree. */
	get bindings(): ReadonlyMap<string, ManagedPhaseBinding> {
		return this.#bindings;
	}

	get armed(): boolean {
		return this.#armed;
	}

	/** Record `binding` as its worktree's bound phase. */
	bind(binding: ManagedPhaseBinding): void {
		this.#record({ k: "bind", binding });
	}

	/** Record that `cwd` has no bound phase any more (consumed or ended). */
	unbind(cwd: string): void {
		if (this.#bindings.has(cwd)) this.#record({ k: "unbind", cwd });
	}

	setArmed(value: boolean): void {
		if (this.#armed !== value) this.#record({ k: "armed", value });
	}

	/** Durably record that the coordinator edited files directly during `binding`'s phase. */
	markCoordinatorEdited(binding: Pick<ManagedPhaseBinding, "cwd" | "path" | "phase" | "digest">): void {
		const phase = phaseKey(binding);
		if (!this.#coordinatorEdited.has(phase)) this.#record({ k: "coordinator-edited", phase });
	}

	/** Whether direct coordinator edits were observed during `binding`'s phase. */
	coordinatorEdited(binding: Pick<ManagedPhaseBinding, "cwd" | "path" | "phase" | "digest">): boolean {
		return this.#coordinatorEdited.has(phaseKey(binding));
	}

	/** Resolve once everything recorded so far is on disk; reject when the store latched a write failure. */
	async durable(): Promise<void> {
		await this.#store?.flush?.();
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
				pause ??= `row ${ordinal} has an attempt (call ${latest.call}, item ${latest.item}) whose outcome is unknown after a restart; ${REBIND_REMEDY}`;
			}
		}
		return { claimed, pause };
	}

	/**
	 * Holds of the ended (failed, cancelled, abandoned) newest attempts of `rows`: the claims a fresh attempt
	 * replaces. The policy gives a claim up only for its exact hold, so this is how a retry reclaims a row
	 * without a rebind (amendment C2).
	 */
	replaceableHolds(binding: ManagedPhaseBinding, rows: readonly number[]): string[] {
		const phase = phaseKey(binding);
		return rows.flatMap(ordinal => {
			const latest = this.#latest(phase, ordinal);
			return latest && Object.hasOwn(REPLACEABLE, this.#stateOf(latest)) ? latest.holds : [];
		});
	}

	/** Whether an attempt this journal recorded reserved policy hold `hold`. */
	recordsHold(hold: string): boolean {
		for (const attempt of this.#attempts.values()) if (attempt.holds.includes(hold)) return true;
		return false;
	}

	/** Whether a running attempt of this process owns policy hold `hold`. */
	ownsLiveHold(hold: string): boolean {
		for (const attempt of this.#attempts.values()) {
			if (attempt.holds.includes(hold) && this.#stateOf(attempt) === "active") return true;
		}
		return false;
	}

	/** Whether the journal knows any attempt for `ordinal` of `binding`. */
	hasAttempt(binding: ManagedPhaseBinding, ordinal: number): boolean {
		return this.#latest(phaseKey(binding), ordinal) !== undefined;
	}

	/**
	 * Whether the phase ended attempt `id` (or it failed or was cancelled): a live child of it must send
	 * nothing more. An attempt this journal never recorded (another session's) is not revoked.
	 */
	attemptRevoked(id: string, paired = false): boolean {
		const attempt = this.#attempts.get(id);
		if (!attempt) return false;
		return Object.hasOwn(REPLACEABLE, attempt.state) || (paired && this.#stateOf(attempt) === "unknown");
	}

	/** Why new work on `rows` must wait, or undefined. */
	pauseReason(binding: ManagedPhaseBinding, rows: readonly number[]): string | undefined {
		const phase = phaseKey(binding);
		for (const ordinal of rows) {
			const latest = this.#latest(phase, ordinal);
			if (latest && this.#stateOf(latest) === "unknown") {
				return `row ${ordinal} has an attempt whose outcome is unknown after a restart; ${REBIND_REMEDY}`;
			}
		}
		return undefined;
	}

	/** Record a new attempt claiming `rows` under `authorization`; throws when a row's newest attempt cannot be replaced. */
	beginAttempt(args: {
		binding?: ManagedPhaseBinding;
		/** Unbound execution-only work has a request digest and no phase coverage. */
		taskDigest?: string;
		rows: readonly number[];
		call: string;
		item: string;
		agent?: string;
		authorization: ManagedRouteAuthorization;
	}): ManagedAttempt {
		const { binding, rows, call, item, authorization } = args;
		if (!binding && !args.taskDigest) throw new ManagedRoutingError("Missing attempt binding.");
		const phase = binding ? phaseKey(binding) : "task:" + call;
		for (const ordinal of rows) {
			if (!binding) throw new ManagedRoutingError("Cannot claim rows without a phase.");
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
			digest: binding?.digest ?? args.taskDigest!,
			...(args.taskDigest !== undefined ? { taskDigest: args.taskDigest } : {}),
			ordinals: [...rows],
			generation: binding ? this.generationFor(binding, rows) : authorization.attempt,
			call,
			item,
			...(args.agent ? { agent: args.agent } : {}),
			...(authorization.harness ? { harness: authorization.harness } : {}),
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

	/** Bind the registry handle, native session id, and optional transcript path before the first turn. */
	async assignChild(id: string, agentId: string, child: string, childTranscript?: string): Promise<void> {
		const attempt = this.#attempts.get(id);
		if (!attempt || this.#stateOf(attempt) !== "active" || attempt.agentId || !child)
			throw new ManagedRoutingError("This attempt cannot start another child.");
		this.#record({
			k: "child",
			id,
			agentId,
			child,
			...(childTranscript ? { childTranscript } : {}),
		});
		await this.durable();
	}

	/** Durably name the grant about to leave for another Mac, so a restart can still ask about it. */
	async sendRemote(id: string, remote: AttemptRemote): Promise<void> {
		const attempt = this.#attempts.get(id);
		if (!attempt || this.#stateOf(attempt) !== "active")
			throw new ManagedRoutingError("This attempt cannot start another child.");
		this.#record({ k: "remote", id, remote });
		await this.durable();
	}

	/**
	 * This process lost a remote child it cannot prove ended. The attempt reads `unknown` from here on,
	 * exactly as after a restart: it keeps its rows and nothing replaces it until
	 * {@link recoverRemote} or an explicit rebind.
	 */
	abandonRemote(id: string): void {
		const attempt = this.#attempts.get(id);
		if (attempt?.state === "active" && attempt.remote) this.#live.delete(id);
	}

	/** Attempts sent to another Mac whose end this journal does not know. */
	unconfirmedRemotes(): ManagedAttempt[] {
		return [...this.#attempts.values()]
			.filter(attempt => attempt.remote && this.#stateOf(attempt) === "unknown")
			.map(attempt => ({ ...attempt, state: "unknown" as const }));
	}

	/**
	 * End an `unknown` attempt on proof that the child of exactly `digest` ended. Its result arrived after
	 * the parent call it belonged to, so it covers nothing: the attempt is `abandoned` and may be replaced.
	 */
	recoverRemote(id: string, digest: string, reason: string): boolean {
		const attempt = this.#attempts.get(id);
		if (!attempt || attempt.remote?.digest !== digest || this.#stateOf(attempt) !== "unknown") return false;
		this.#record({ k: "settle", id, state: "abandoned", reason });
		return true;
	}

	/** The child may have spent from here on. */
	markSpent(id: string): void {
		const attempt = this.#attempts.get(id);
		if (attempt?.state === "active" && !attempt.spent) this.#record({ k: "spent", id });
	}

	/** Settle an attempt still active; a late settlement of an attempt that ended (or was replaced) changes nothing. */
	settle(id: string, settlement: AttemptSettlement): { applied: boolean; state: AttemptState; known: boolean } {
		const attempt = this.#attempts.get(id);
		// Unknown: another session's attempt (the root moved to a new transcript); nothing here records it.
		if (!attempt) return { applied: false, state: "unknown", known: false };
		const state = this.#stateOf(attempt);
		if (state !== "active") return { applied: false, state, known: true };
		this.#record({
			k: "settle",
			id,
			state: settlement.state,
			...(settlement.served === undefined ? {} : { served: settlement.served }),
			...(settlement.child === undefined ? {} : { child: settlement.child }),
			...(settlement.childTranscript === undefined ? {} : { childTranscript: settlement.childTranscript }),
			...(settlement.reason === undefined ? {} : { reason: settlement.reason }),
		});
		this.#live.delete(id);
		return { applied: true, state: settlement.state, known: true };
	}

	/**
	 * Whether every row of `binding` is covered. A row with a native attempt needs
	 * its newest attempt `verified`; a row with no native attempt may be covered
	 * by an explicit legacy reconciliation from Borg. Legacy rows are returned
	 * separately and never counted as native `served` evidence. No attempt of the
	 * phase may still be running (or unknown).
	 */
	coverage(
		binding: ManagedPhaseBinding,
		legacy: readonly ManagedLegacyCoverage[] = [],
	): PhaseCoverage {
		const phase = phaseKey(binding);
		if (binding.ordinals.length === 0) {
			return { ok: false, reason: `phase ${binding.phase} of ${binding.path} has no assignment rows to verify` };
		}
		const legacyRows = new Map<number, ManagedLegacyCoverage>();
		for (const row of legacy) {
			if (!binding.ordinals.includes(row.ordinal) || legacyRows.has(row.ordinal)) {
				return { ok: false, reason: `legacy coverage names row ${row.ordinal} outside this phase or twice` };
			}
			legacyRows.set(row.ordinal, row);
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
		const legacyServed: ManagedLegacyCoverage[] = [];
		for (const ordinal of binding.ordinals) {
			const latest = this.#latest(phase, ordinal);
			const legacyRow = legacyRows.get(ordinal);
			if (!latest) {
				if (legacyRow) {
					legacyServed.push(legacyRow);
					continue;
				}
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
		return { ok: true, served, ...(legacyServed.length > 0 ? { legacy: legacyServed } : {}) };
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
	 * Record the single-use intent of a commit about to consume the phase, and confirm it is on disk
	 * before returning. Refuses (returns the reason) while another intent is pending or the phase was
	 * already consumed; the check and the write are one synchronous step, so of two racing callers in
	 * this process at most one opens. An intent the store could not persist is closed `no-write` (Git
	 * was never touched) and refused: nothing may be written to Git on an unrecorded intent.
	 */
	async openIntent(binding: ManagedPhaseBinding, request: IntentRequest): Promise<ConsumptionIntent | string> {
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
		try {
			await this.durable();
		} catch (error) {
			this.#apply({ k: "intent-closed", id: intent.id, outcome: "no-write" });
			return `the commit intent could not be persisted (${error instanceof Error ? error.message : String(error)}); nothing was written to Git`;
		}
		return { ...intent };
	}

	/**
	 * Record how an intent ended: `no-write` frees the phase for a retry, `committed` consumes it for
	 * good and resolves only once that is on disk (rejects when the store could not persist it).
	 * An intent this journal does not hold (another session's) is ignored.
	 */
	async closeIntent(id: string, close: IntentClose): Promise<void> {
		if (!this.#intents.has(id)) return;
		this.#record({
			k: "intent-closed",
			id,
			outcome: close.outcome,
			...(close.outcome === "committed" ? { sha: close.sha } : {}),
		});
		if (close.outcome === "committed") await this.durable();
	}
}
