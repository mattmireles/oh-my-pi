/**
 * A managed child running on another Mac, as the rest of this session sees it: an ordinary subagent
 * that runs elsewhere (`runsElsewhere`, as an extension's agent does), with the same lifecycle frames.
 *
 * A finished child stays addressable. A direct message starts one more turn on its own Mac, under a
 * fresh policy decision for its unchanged route and a grant one generation newer; that turn's answer
 * reaches the parent as a background job and its changes merge like the first turn's.
 *
 * Caller: `./structured-subagent`.
 */
import { Snowflake } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { IrcBus } from "../irc/bus";
import type { ToolSession } from "../tools";
import { emitSubagentFrame } from "../utils/event-bus";
import { applyEligibleNestedPatches, mergeIsolatedChanges } from "./isolation-runner";
import { attachManagedBlock, runAuthorizedFollowUp } from "./managed/dispatch";
import { baseFailure } from "./managed/host-exec-runner";
import { ManagedRoutingError } from "./managed/policy";
import { type RemoteChildTurn, runRemoteChild } from "./managed/remote-child";
import type { ManagedRoot } from "./managed/roots";
import type { ManagedRouteAuthorization } from "./managed/types";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "./session-observer-registry";
import type { SingleResult } from "./task-details";
import { getRepoRoot } from "./worktree";

/** Fresh policy decision for one more turn of a known child (`./structured-subagent`). */
export type ReauthorizeChild = (args: {
	root: ManagedRoot;
	session: ToolSession;
	childId: string;
	call: string;
	item: string;
	signal?: AbortSignal;
}) => Promise<ManagedRouteAuthorization>;

/** Run a placed child's first turn and keep it reachable afterwards. */
export async function runRemoteAgent(args: {
	turn: RemoteChildTurn;
	reauthorize: ReauthorizeChild;
}): Promise<SingleResult> {
	const { turn } = args;
	const { options, authorization, root } = turn;
	const { id, agent, index } = options;
	const registry = AgentRegistry.global();
	const ref = registry.registerIfAvailable(
		{
			id,
			displayName: id,
			kind: "sub",
			parentId: options.parentAgentId ?? MAIN_AGENT_ID,
			session: null,
			sessionFile: null,
			status: "running",
			activity: options.description,
			history: { agent: agent.name, resolvedModel: authorization.route },
			runsElsewhere: true,
		},
		null,
	);
	if (!ref) {
		const { requestKey } = authorization.remote!;
		root.hostExec?.cancel(requestKey, requestKey);
		return baseFailure(options, Date.now(), `Agent id "${id}" is already in use.`);
	}
	const frame = (status: SubagentLifecyclePayload["status"]): void => {
		const payload: SubagentLifecyclePayload = {
			id,
			agent: agent.name,
			agentSource: agent.source,
			...(options.description ? { description: options.description } : {}),
			status,
			model: authorization.route,
			...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
			index,
			...(options.detached ? { detached: true } : {}),
		};
		emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
	};
	frame("started");
	let result: SingleResult | undefined;
	try {
		result = await runRemoteChild(turn);
		return result;
	} finally {
		frame(result?.aborted ? "aborted" : result?.exitCode === 0 ? "completed" : "failed");
		// An execution-only root takes new work only from its host.
		if (
			result?.exitCode === 0 &&
			options.keepAlive !== false &&
			!root.executionOnly &&
			turn.request.session.asyncJobManager
		)
			acceptFollowUps(args, frame, ref);
		else {
			registry.unregister(id, ref);
			// Nothing will message it again: let the host release its worktree and process.
			if (result && !result.unconfirmed)
				root.hostExec?.cancel(authorization.remote!.requestKey, authorization.remote!.requestKey);
		}
	}
}

/** Take direct messages for a finished child, one turn at a time. */
function acceptFollowUps(
	{ turn, reauthorize }: { turn: RemoteChildTurn; reauthorize: ReauthorizeChild },
	frame: (status: SubagentLifecyclePayload["status"]) => void,
	ref: AgentRef,
): void {
	const { root, options, request, authorization } = turn;
	const { session } = request;
	const { id } = options;
	const registry = AgentRegistry.global();
	const { requestKey, host } = authorization.remote!;
	let busy = false;
	const stop = () => {
		if (!root.remoteReceivers.delete(id)) return;
		detach();
		registry.unregister(id, ref);
		// Let the host release the kept worktree and process.
		root.hostExec?.cancel(requestKey, requestKey);
	};
	const detach = IrcBus.global().attachReceiver(id, async message => {
		if (message.broadcast) return;
		if (busy) throw new Error(`Agent "${id}" takes no messages mid-turn; message it once its turn ends.`);
		const manager = session.asyncJobManager;
		if (!manager || !root.hostExec?.remote) throw new Error(`Agent "${id}" ran on ${host}, which is not connected.`);
		manager.register(
			"task",
			options.description ?? id,
			async ({ signal }) => {
				let status: "completed" | "failed" | "aborted" = "failed";
				frame("started");
				try {
					const text = await followUp(turn, reauthorize, message.body, signal, stop);
					status = "completed";
					return text;
				} catch (error) {
					if (signal.aborted) status = "aborted";
					throw error;
				} finally {
					busy = false;
					if (root.remoteReceivers.has(id)) registry.setStatus(id, "idle", ref);
					frame(status);
				}
			},
			{ id, ownerId: options.parentAgentId ?? MAIN_AGENT_ID, agentId: id },
		);
		// Set only once the job exists: a full job table throws above and leaves the child idle.
		busy = true;
		registry.setStatus(id, "running", ref);
	});
	root.remoteReceivers.set(id, stop);
	registry.setStatus(id, "idle", ref);
}

/** One revived turn; returns the text the parent reads, or throws its failure. */
async function followUp(
	first: RemoteChildTurn,
	reauthorize: ReauthorizeChild,
	message: string,
	signal: AbortSignal,
	stop: () => void,
): Promise<string> {
	const { root, request, options, policy } = first;
	const { session } = request;
	const call = `follow-up:${Snowflake.next()}`;
	const authorization = await reauthorize({ root, session, childId: options.id, call, item: "0", signal });
	let spent = false;
	const result = await runAuthorizedFollowUp(root, authorization, async () => {
		const turn = await runRemoteChild({
			root,
			authorization,
			request,
			policy,
			message,
			options: {
				...options,
				signal,
				task: message,
				assignment: message,
				onFirstChatDispatch: () => {
					spent = true;
				},
			},
		});
		// Its end is unknown, it was told to stop, or its work was refused: another turn could run beside
		// this one or build on changes the parent never took.
		if (turn.unconfirmed || turn.unverified || turn.aborted) stop();
		// Settles the reservation as never used.
		if (!spent) throw new ManagedRoutingError(turn.error ?? "The subagent's turn did not start.");
		return attachManagedBlock(authorization, turn);
	});
	let summary = "";
	if (policy.isIsolated && policy.applyChanges && result.exitCode === 0) {
		const repoRoot = await getRepoRoot(session.cwd);
		const merged = await mergeIsolatedChanges({
			result,
			repoRoot,
			mergeMode: "patch",
			recordFileChange: change => session.recordFileChange?.(change),
			parentAgentId: options.parentAgentId ?? MAIN_AGENT_ID,
		});
		summary = merged.summary;
		if (merged.changesApplied !== false) {
			const nested = await applyEligibleNestedPatches({
				result,
				repoRoot,
				mergeMode: "patch",
				changesApplied: merged.changesApplied,
				mergedBranchForNestedPatches: false,
			});
			summary += nested.summary;
		}
	} else if (result.hasRootChanges && result.patchPath) {
		summary = `\n\nChanges kept, not applied: ${result.patchPath}`;
	}
	if (result.error !== undefined) throw new Error(`${result.error}${summary}`);
	return `${result.output}${summary}`;
}
