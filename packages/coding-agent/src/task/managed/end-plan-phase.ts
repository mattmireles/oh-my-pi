/**
 * `end_plan_phase()`: ends managed plan execution after the final phase or on cancellation. It
 * disarms the root, ends every bound phase in the journal (an attempt still running or unknown
 * becomes `abandoned`, so its late frames are ignored) and releases the holds of those attempts:
 * `refused-pre-spend` when the child never spent, `abandoned` otherwise. Managed-blocked roots still
 * disarm; their holds expire on the policy's side.
 */
import { type } from "@oh-my-pi/omptype";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import description from "../../prompts/tools/end-plan-phase.md" with { type: "text" };
import { settleHoldIds } from "./dispatch";
import { clearClaimedRows, type ManagedRoot } from "./roots";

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
			let abandoned = 0;
			let released = 0;
			for (const binding of root.bindings.values()) {
				for (const attempt of root.journal.endPhase(binding)) {
					await settleHoldIds(root, attempt.holds, attempt.spent ? "abandoned" : "refused-pre-spend");
					if (attempt.spent) abandoned++;
					else released++;
				}
				clearClaimedRows(binding);
			}
			const phases = root.bindings.size;
			root.bindings.clear();
			root.armed = false;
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
