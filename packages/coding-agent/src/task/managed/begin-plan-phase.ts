/**
 * `begin_plan_phase(path, phase)`: binds a tracked plan phase for a managed
 * root through the policy's `phase` operation (Borg's `bindPlanPhase`). Only
 * managed main sessions get the tool, so unmanaged tool lists are unchanged.
 * One phase is active per root and worktree; rebinding the same phase keeps its
 * row claims. The policy's answer names the phase's attempt generation and the rows it
 * already holds (amendment C2); they merge with the durable journal, so a restarted worker,
 * `/new` or a resumed session continues the phase instead of re-spending its rows. `rebind`
 * abandons the live holds of a worker the owner confirmed gone and starts the next generation.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import description from "../../prompts/tools/begin-plan-phase.md" with { type: "text" };
import { ManagedRoutingError, runPolicyOperation } from "./policy";
import type { ManagedRoot } from "./roots";
import { writePolicyRefusal } from "../write-policy";
import type { HeldRow, ManagedLegacyCoverage, ManagedPhaseBinding } from "./types";

const beginPlanPhaseSchema = type({
	path: type("string").describe("Repository-relative path of the tracked plan"),
	phase: type("number.integer > 0").describe("Phase number to implement"),
	"rebind?": type("boolean").describe(
		"Abandon the live holds of the previous worker of this phase and start the next generation; only after confirming that worker is gone",
	),
});

/** The row ordinals a `phase` answer describes: row objects with `ordinal`, a row list, or a count. */
function bindingOrdinals(rows: unknown): number[] | undefined {
	if (typeof rows === "number" && Number.isSafeInteger(rows) && rows >= 0) {
		return Array.from({ length: rows }, (_, index) => index + 1);
	}
	if (!Array.isArray(rows)) return undefined;
	const ordinals = rows.map((row, index) =>
		isRecord(row) && typeof row.ordinal === "number" ? row.ordinal : index + 1,
	);
	return ordinals.every(ordinal => Number.isSafeInteger(ordinal) && ordinal >= 1) ? ordinals : undefined;
}

const HELD_STATES: Readonly<Record<string, true>> = { live: true, spent: true, released: true, abandoned: true };

/** The attempt generation a `phase` answer reports (1 until a rebind); a malformed one blocks the bind. */
function answerGeneration(answer: Record<string, unknown>): number {
	if (answer.generation === undefined) return 1;
	if (typeof answer.generation !== "number" || !Number.isSafeInteger(answer.generation) || answer.generation < 1) {
		throw new ManagedRoutingError("The routing policy's phase answer carries a malformed generation.");
	}
	return answer.generation;
}

/** The rows a `phase` answer reports Borg holds; absent means none. */
export function heldRowsFromAnswer(answer: Record<string, unknown>): HeldRow[] {
	if (answer.held === undefined) return [];
	const malformed = () => new ManagedRoutingError("The routing policy's phase answer carries malformed held rows.");
	if (!Array.isArray(answer.held)) throw malformed();
	return answer.held.map(entry => {
		if (
			!isRecord(entry) ||
			typeof entry.ordinal !== "number" ||
			!Number.isSafeInteger(entry.ordinal) ||
			entry.ordinal < 1 ||
			typeof entry.generation !== "number" ||
			!Number.isSafeInteger(entry.generation) ||
			typeof entry.hold !== "string" ||
			typeof entry.state !== "string" ||
			!Object.hasOwn(HELD_STATES, entry.state)
		) {
			throw malformed();
		}
		return {
			ordinal: entry.ordinal,
			generation: entry.generation,
			hold: entry.hold,
			state: entry.state as HeldRow["state"],
		};
	});
}

const LEGACY_EVIDENCE = /^[0-9a-f]{64}$/;

/**
 * The pre-`borg.37` assignments the policy reconciled as legacy. Absent means
 * none. A malformed list blocks the bind: legacy coverage is a claim about
 * work the engine cannot verify, so it is never guessed or partially read.
 */
export function legacyCoverageFromAnswer(answer: Record<string, unknown>): ManagedLegacyCoverage[] {
	if (answer.legacy === undefined) return [];
	const malformed = () => new ManagedRoutingError("The routing policy's phase answer carries malformed legacy coverage.");
	if (!Array.isArray(answer.legacy)) throw malformed();
	const seen = new Set<number>();
	return answer.legacy.map(entry => {
		if (
			!isRecord(entry) ||
			typeof entry.ordinal !== "number" ||
			!Number.isSafeInteger(entry.ordinal) ||
			entry.ordinal < 1 ||
			seen.has(entry.ordinal) ||
			typeof entry.route !== "string" ||
			entry.route.length === 0 ||
			(entry.level !== undefined && (typeof entry.level !== "string" || entry.level.length === 0)) ||
			typeof entry.evidence !== "string" ||
			!LEGACY_EVIDENCE.test(entry.evidence)
		) {
			throw malformed();
		}
		seen.add(entry.ordinal);
		return {
			ordinal: entry.ordinal,
			route: entry.route,
			...(entry.level === undefined ? {} : { level: entry.level }),
			evidence: entry.evidence,
		};
	});
}

/** Normalize the policy's `phase` answer into a binding for `cwd`, or throw its refusal. */
export function phaseBindingFromAnswer(answer: Record<string, unknown>, cwd: string): ManagedPhaseBinding {
	if (answer.refused !== undefined) {
		const reason = isRecord(answer.refused) && typeof answer.refused.reason === "string" ? answer.refused.reason : "";
		throw new ManagedRoutingError(`The routing policy refused to bind this phase${reason ? `: ${reason}` : "."}`);
	}
	const binding = answer.binding;
	if (!isRecord(binding)) throw new ManagedRoutingError("The routing policy's phase answer carries no binding.");
	const ordinals = bindingOrdinals(binding.rows);
	if (
		typeof binding.path !== "string" ||
		typeof binding.phase !== "number" ||
		typeof binding.digest !== "string" ||
		!binding.digest ||
		!ordinals
	) {
		throw new ManagedRoutingError("The routing policy's phase binding is malformed.");
	}
	return {
		cwd,
		path: binding.path,
		phase: binding.phase,
		digest: binding.digest,
		generation: answerGeneration(answer),
		...(typeof binding.difficulty === "string" ? { difficulty: binding.difficulty } : {}),
		ordinals,
	};
}

/** Result of binding (or rebinding) a tracked plan phase on a managed root. */
export interface BeginPlanPhaseOutcome {
	path: string;
	phase: number;
	digest: string;
	generation: number;
	difficulty?: string;
	rowCount: number;
	outstanding: number[];
	pause?: string;
	legacy: ManagedLegacyCoverage[];
}

/** Shared phase-bind implementation for `begin_plan_phase` and the paired execution-root RPC. */
export async function executeBeginPlanPhase(
	root: ManagedRoot,
	cwd: string,
	params: { path: string; phase: number; rebind?: boolean; confirmedExit?: boolean },
	signal?: AbortSignal,
): Promise<BeginPlanPhaseOutcome> {
	if (root.writePolicy === "read-only-strict") {
		throw new ManagedRoutingError(writePolicyRefusal(root.writePolicy, "begin_plan_phase"));
	}
	// Managed-blocked: refused with the host's reason before anything else (`argv()` throws it).
	const argv = root.argv();
	const active = root.bindings.get(cwd);
	if (
		active &&
		(active.path !== params.path || active.phase !== params.phase) &&
		root.unclaimedRows(active).length > 0
	) {
		throw new ManagedRoutingError(
			`Phase ${active.phase} of ${active.path} is still active in this worktree with unclaimed rows; finish it before binding another phase.`,
		);
	}
	const answer = await runPolicyOperation(
		argv,
		{
			op: "phase",
			cwd,
			plan: params.path,
			phase: params.phase,
			...(params.rebind ? { rebind: true } : {}),
			...(params.confirmedExit ? { confirmedExit: true } : {}),
		},
		signal,
	);
	const binding = phaseBindingFromAnswer(answer, cwd);
	const held = heldRowsFromAnswer(answer);
	const legacy = legacyCoverageFromAnswer(answer);
	if (legacy.some(row => !binding.ordinals.includes(row.ordinal))) {
		throw new ManagedRoutingError("The routing policy's legacy coverage names a row outside this phase.");
	}
	if (params.rebind) {
		// The policy abandoned the live holds of the old worker: end its attempts here too, so a
		// child still running for it sends nothing more, and the journal frees the rows with it.
		root.revoke(root.journal.endPhase(binding).map(attempt => attempt.id));
	}
	root.bindPhase(binding, held);
	// Reopening a phase restores what the journal recorded for it: covered rows stay covered and
	// claimed, never fresh spendable rows; an attempt of a dead process pauses the phase.
	const outstanding = root.unclaimedRows(binding);
	const pause = root.pauseReason(binding, binding.ordinals);
	return {
		path: binding.path,
		phase: binding.phase,
		digest: binding.digest,
		generation: binding.generation,
		...(binding.difficulty ? { difficulty: binding.difficulty } : {}),
		rowCount: binding.ordinals.length,
		outstanding,
		...(pause ? { pause } : {}),
		legacy,
	};
}

export function createBeginPlanPhaseTool(root: ManagedRoot): CustomTool<typeof beginPlanPhaseSchema> {
	return {
		name: "begin_plan_phase",
		label: "Begin Plan Phase",
		description,
		parameters: beginPlanPhaseSchema,
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, params, _onUpdate, ctx, signal) {
			if (params.rebind === true && root.children.size > 0) {
				throw new ManagedRoutingError("Wait for or stop active workers in this chat before rebinding.");
			}
			const outcome = await executeBeginPlanPhase(
				root,
				ctx.sessionManager.getCwd(),
				params.rebind === true ? { ...params, confirmedExit: true } : params,
				signal,
			);
			const legacyNote =
				outcome.legacy.length > 0
					? ` Legacy-reconciled rows: ${outcome.legacy.map(row => row.ordinal).join(", ")} (pre-borg.37 evidence, not native verification).`
					: "";
			return {
				content: [
					{
						type: "text",
						text: `Bound phase ${outcome.phase} of ${outcome.path} (${outcome.rowCount} rows${outcome.difficulty ? `, ${outcome.difficulty}` : ""}, generation ${outcome.generation}). Outstanding rows: ${outcome.outstanding.length > 0 ? outcome.outstanding.join(", ") : "none"}.${outcome.pause ? ` Paused: ${outcome.pause}.` : ""}${legacyNote}`,
					},
				],
				details: {
					path: outcome.path,
					phase: outcome.phase,
					digest: outcome.digest,
					generation: outcome.generation,
					outstanding: outcome.outstanding,
					legacy: outcome.legacy,
				},
			};
		},
	};
}
