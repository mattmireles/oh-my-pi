/**
 * Subagent run, follow-up turn, and cold-revive entry points across worker links.
 *
 * Worker side: serves main's routed `runSubprocess` (`../executor-routing`), follow-up
 * turns of sessions homed here, and cold revives. Main side: serves follow-up turns a
 * worker forwards for sessions homed elsewhere, routing them on.
 */
import { runFollowUpTurnOnThisThread, runSubagentFollowUpTurn, runSubagentRunRequest } from "../../task/executor";
import { managedRootById } from "../../task/managed/roots";
import type { RpcHostExecStartedReply } from "../../modes/rpc/host-exec";
import { invalidateRemoteAuthAvailability } from "./auth-remote";
import {
	handleHostExecStarted,
	type MainHostExecRequest,
	type MainHostExecResponse,
	setWorkerMainLink,
} from "../executor-routing";
import type { ThreadService } from "../services";

/** Subagent run, follow-up turn, and cold-revive entry points across worker links; see the module doc. */
export const executorThreadService: ThreadService = {
	name: "executor",

	installMain(peer) {
		// A worker routes follow-ups of sessions homed elsewhere through main.
		peer.link.handle("runFollowUpTurn", options => runSubagentFollowUpTurn(options));
		peer.link.handle("hostExec", async (raw: MainHostExecRequest): Promise<MainHostExecResponse> => {
			const root = managedRootById(raw.rootSessionId);
			const hostExec = root?.executionOnly ? undefined : root?.hostExec;
			if (!hostExec?.isEnabled) {
				throw new Error("Host execution is unavailable for this session.");
			}
			switch (raw.kind) {
				case "inventory":
					return { kind: "inventory", reply: await hostExec.inventory() };
				case "prepare":
					return { kind: "prepare", reply: await hostExec.prepare(raw.params) };
				case "run": {
					const reply = await hostExec.run(raw.params, {
						onStarted: frame => {
							void peer.link.call("hostExecStarted", raw.params.requestKey, frame).catch(() => {});
						},
					});
					return { kind: "run", reply };
				}
				case "cancel":
					hostExec.cancel(raw.targetId, raw.requestKey);
					return { kind: "cancel" };
			}
		});
	},

	installWorker(link) {
		setWorkerMainLink(link);
		link.handle("hostExecStarted", (requestKey: string, frame: RpcHostExecStartedReply) => {
			handleHostExecStarted(requestKey, frame);
		});
		link.handle("runSubprocess", request => {
			// Main may have changed key overrides (e.g. `--api-key` on a session switch) since the last run here.
			const storage = request.options.modelRegistry?.authStorage ?? request.options.authStorage;
			if (storage) invalidateRemoteAuthAvailability(storage);
			return runSubagentRunRequest(request);
		});
		// Main resolved the home already; running here never bounces the turn back.
		link.handle("runFollowUpTurn", options => runFollowUpTurnOnThisThread(options));
		link.handle("revivePersisted", async (spec, expected) => {
			const { revivePersistedSubagent } = await import("../../task/persisted-revive");
			return revivePersistedSubagent(spec, expected);
		});
	},
};
