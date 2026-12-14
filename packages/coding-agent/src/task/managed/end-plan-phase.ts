/**
 * `end_plan_phase()`: ends managed plan execution after the final phase or on cancellation. It
 * disarms the root, ends every bound phase in the journal (an attempt still running or unknown
 * becomes `abandoned`, so its late frames are ignored and the send gate stops it) and releases the
 * holds of those attempts: `refused-pre-spend` when the child never spent, `abandoned` otherwise.
 * Every phase is revoked before any hold is released, so no child outlives its hold. Managed-blocked
 * roots still disarm; their holds expire on the policy's side.
 */
import { type } from "@oh-my-pi/omptype";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import description from "../../prompts/tools/end-plan-phase.md" with { type: "text" };
import { settleHoldIds } from "./dispatch";
import type { ManagedRoot } from "./roots";

const endPlanPhaseSchema = type({});

export function createEndPlanPhaseTool(root: ManagedRoot): CustomTool<typeof endPlanPhaseSchema> {
	return {
		name: "end_plan_phase",
		label: "End Plan Phase",
		description,
		parameters: endPlanPhaseSchema,
		loadMode: "essential",
		approval: "read",
		async execute() {
			const bindings = [...root.bindings.values()];
			// Revoke first, synchronously: a child awaiting startup then finds its attempt ended at the
			// send gate, and no row can be claimed again, before the (awaited) hold releases below.
			const ended = bindings.map(binding => root.journal.endPhase(binding));
			root.revoke(ended.flat().map(attempt => attempt.id));
			for (const binding of bindings) root.unbindPhase(binding.cwd);
			root.disarm();
			let abandoned = 0;
			let released = 0;
			for (const attempts of ended) {
				for (const attempt of attempts) {
					await settleHoldIds(root, attempt.holds, attempt.spent ? "abandoned" : "refused-pre-spend");
					if (attempt.spent) abandoned++;
					else released++;
				}
			}
			const phases = bindings.length;
			return {
				content: [
					{
						type: "text",
						text: `Ended managed plan execution (${phases} phase${phases === 1 ? "" : "s"}); released ${released} unspent and abandoned ${abandoned} spent hold${released + abandoned === 1 ? "" : "s"}. Row work and phase commits are refused until begin_plan_phase binds a phase again.`,
					},
				],
				details: { phases, released, abandoned },
			};
		},
	};
}
