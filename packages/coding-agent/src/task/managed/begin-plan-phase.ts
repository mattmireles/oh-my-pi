/**
 * `begin_plan_phase(path, phase)`: binds a tracked plan phase for a managed
 * root through the policy's `phase` operation (Borg's `bindPlanPhase`). Only
 * managed main sessions get the tool, so unmanaged tool lists are unchanged.
 * One phase is active per root and worktree; rebinding the same phase keeps its
 * row claims.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import description from "../../prompts/tools/begin-plan-phase.md" with { type: "text" };
import { ManagedRoutingError, runPolicyOperation } from "./policy";
import { type ManagedRoot, restoreClaimedRows, unclaimedRows } from "./roots";
import type { ManagedPhaseBinding } from "./types";

const beginPlanPhaseSchema = type({
	path: type("string").describe("Repository-relative path of the tracked plan"),
	phase: type("number.integer > 0").describe("Phase number to implement"),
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
		generation: typeof binding.generation === "number" ? binding.generation : 1,
		...(typeof binding.difficulty === "string" ? { difficulty: binding.difficulty } : {}),
		ordinals,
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
			// Managed-blocked: refused with the host's reason before anything else (`argv()` throws it).
			const argv = root.argv();
			const cwd = ctx.sessionManager.getCwd();
			const active = root.bindings.get(cwd);
			if (
				active &&
				(active.path !== params.path || active.phase !== params.phase) &&
				unclaimedRows(active).length > 0
			) {
				throw new ManagedRoutingError(
					`Phase ${active.phase} of ${active.path} is still active in this worktree with unclaimed rows; finish it before binding another phase.`,
				);
			}
			const answer = await runPolicyOperation(
				argv,
				{ op: "phase", cwd, plan: params.path, phase: params.phase },
				signal,
			);
			const binding = phaseBindingFromAnswer(answer, cwd);
			root.bindings.set(cwd, binding);
			// Reopening a phase restores what the journal recorded for it: covered rows stay covered and
			// claimed, never fresh spendable rows; an attempt of a dead process pauses the phase.
			const restored = root.journal.restore(binding);
			restoreClaimedRows(binding, restored.claimed);
			const outstanding = unclaimedRows(binding);
			return {
				content: [
					{
						type: "text",
						text: `Bound phase ${binding.phase} of ${binding.path} (${binding.ordinals.length} rows${binding.difficulty ? `, ${binding.difficulty}` : ""}). Outstanding rows: ${outstanding.length > 0 ? outstanding.join(", ") : "none"}.${restored.pause ? ` Paused: ${restored.pause}.` : ""}`,
					},
				],
				details: { path: binding.path, phase: binding.phase, digest: binding.digest, outstanding },
			};
		},
	};
}
