/**
 * The managed batch barrier. For one call (a task batch, an eval `agent()`, a
 * workpool's first turn) it validates rows, builds offers, sends exactly one
 * `dispatch`, resolves every decision through the `perCallModel` grants, then
 * runs every `before_subagent_spawn` hook once and refuses a substitution — and
 * only then releases any item. Whatever fails after the policy reserved holds
 * settles them `refused-pre-spend` and releases the claimed rows, so a refused
 * batch never reaches a provider.
 */
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { RpcHostExecOffer } from "../../modes/rpc/host-exec";
import { cfgWorkspaceAdditionalDirectories } from "../../session/context-settings";
import { normalizeWorkspaceDirectory } from "../../session/session-workspace";
import type { ToolSession } from "../../tools";
import { cfgTaskAgentModelOverrides, perCallModelEnabled } from "../settings";
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from "../structured-subagent";
import type { SingleResult } from "../task-details";
import type { AgentDefinition } from "../types";
import {
	authorizationsFromAnswer,
	authorizedSelector,
	type DispatchContext,
	type DispatchItemContext,
	holdIdsIn,
} from "./authorization";
import { judgeServing, managedResultBlock, type SettledResult } from "./evidence";
import type { ManagedAttempt } from "./journal";
import {
	isHostTaskOffer,
	buildAgentOffers,
	filterHostOffersForAgent,
	isNativeAgyReadOnlyCandidate,
	nativeAgyModeForCandidate,
	REVIEW_ROLES,
} from "./offers";
import {
	isManagedRoutingError,
	ManagedRoutingError,
	managedPolicyLimits,
	PolicyProtocolError,
	runReconciledPolicyOperation,
} from "./policy";
import { authorizeGrantedChild, type PlaceableChild, placeManagedChildren, retireLateRemote } from "./remote-child";
import { type ManagedRoot, managedRootFor } from "./roots";
import { strictReadOnlyViolation } from "../write-policy";
import {
	canonicalReviewUnavailableReason,
	type HoldOutcome,
	type ManagedAuthorization,
	type ManagedExemptAuthorization,
	type ManagedOffer,
	type ManagedResultBlock,
	type ManagedRouteAuthorization,
	SPECIALIST_AGENTS,
} from "./types";

/** The only agent whose items may claim plan rows; reviews, scouts and nested work keep their ordinary tier. */
const ROW_AGENT = "task";

/** Coarse caller effort → the effort the policy reads as the request's (it picks the exact level). */
const CALLER_EFFORT: Readonly<Record<string, string>> = { lo: "low", med: "medium", hi: "high" };

/** Engine thinking level → the policy's effort vocabulary (`low|medium|high|max`; its `max` runs at `xhigh`). */
const POLICY_EFFORT: Readonly<Record<string, string>> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "max",
	max: "max",
};

/** One item of a managed call. */
export interface ManagedSpawnSpec {
	item: string;
	request: StructuredSubagentRequest;
	/** Policy the caller already resolved for this request (discovery and validation); resolved here otherwise. */
	policy?: EffectiveSubagentPolicy;
	rows?: number[];
}

/** An item the barrier released: its authorization and the policy it runs with (hook already applied). */
export interface PreparedManagedSpawn {
	authorization: ManagedAuthorization;
	/** The `perCallModel` selector of a route authorization. */
	selector?: string;
	policy: EffectiveSubagentPolicy;
	root: ManagedRoot;
	/** Give back this item's plan-row claims; for an item that never spent. */
	releaseRows: () => void;
	/** The journal attempt of an item claiming plan rows. */
	attempt?: ManagedAttempt;
	/** One-shot continuation of the original barrier. Never serialized into child state. */
	replace?: (signal: AbortSignal) => Promise<PreparedManagedSpawn>;
}

/** Policy resolution and the spawn hook, supplied by `structured-subagent` (which owns both). */
export interface ManagedPreparationDeps {
	resolve(request: StructuredSubagentRequest): Promise<EffectiveSubagentPolicy>;
	/** Fire `before_subagent_spawn`; `refuseSubstitution` makes a model replacement a refusal. */
	runHook(
		request: StructuredSubagentRequest,
		policy: EffectiveSubagentPolicy,
		refuseSubstitution: boolean,
	): Promise<EffectiveSubagentPolicy>;
}

/**
 * Why a spawn keeps its own model chain outside the policy, or undefined for an ordinary managed spawn: a
 * host-shipped specialist (the plan's Mode table) or any spawn of a system job (a `/security` scan).
 */
export function managedExemption(
	session: ToolSession,
	policy: { agent: Pick<AgentDefinition, "name" | "source"> },
	root = managedRootFor(session),
): ManagedExemptAuthorization["reason"] | undefined {
	if (session.systemJob) return "system-job";
	if (
		Object.hasOwn(SPECIALIST_AGENTS, policy.agent.name) &&
		root?.protocol !== 2 &&
		policy.agent.source !== "project"
	) {
		return "specialist";
	}
	return undefined;
}

/** A trusted pin: a model the owner tagged (`^model:level` mention agent). Plan-row pins come from the policy. */
function ownerPin(
	session: ToolSession,
	policy: EffectiveSubagentPolicy,
): { pin: string; ownerPin: true; pinLevel?: string } | undefined {
	if (!(session.getSessionAgents?.() ?? []).includes(policy.agent)) return undefined;
	const selector = policy.agent.model?.[0];
	if (!selector) return undefined;
	const level = policy.agent.thinkingLevel;
	if (level && selector.endsWith(`:${level}`))
		return { pin: selector.slice(0, -level.length - 1), ownerPin: true, pinLevel: level };
	return { pin: selector, ownerPin: true };
}

/** Complete all independent cleanups before reporting missing acknowledgements. Policy errors may contain private data. */
export async function awaitManagedCleanup(operations: readonly Promise<void>[]): Promise<void> {
	if (!operations.length) return;
	const outcomes = await Promise.allSettled(operations);
	let failed = 0;
	for (const outcome of outcomes) if (outcome.status === "rejected") failed++;
	if (failed)
		throw new ManagedRoutingError(
			`Could not confirm reservation cleanup for ${failed} of ${outcomes.length} managed attempts. Stop new dispatches, check the routing policy and reconcile outstanding holds before retrying.`,
		);
}

/** Extra settlement metadata forwarded on `op: "settle"`. */
type SettleExtra = {
	confirmedExit?: true;
	notLaunched?: true;
	preSpendUnavailable?: true;
	unavailableReason?: string;
};

/** Legacy renewals are best-effort. Every paired terminal transition requires all its acknowledgements. */
export async function settleHoldIds(
	root: ManagedRoot,
	holds: readonly string[],
	outcome: HoldOutcome,
	extra?: SettleExtra,
): Promise<void> {
	if (holds.length === 0) return;
	let argv: readonly string[];
	try {
		argv = root.argv();
	} catch (error) {
		if (root.protocol === 2 && outcome !== "live") throw error;
		if (outcome === "live") logger.warn("Managed routing: reservation renewal unavailable");
		return;
	}
	if (root.protocol === 1) {
		for (const hold of holds) await settleInOrder(hold, () => settleOne(argv, hold, outcome, false, extra));
		return;
	}
	const settled = await Promise.allSettled(
		holds.map(hold => settleInOrder(hold, () => settleOne(argv, hold, outcome, true, extra))),
	);
	if (settled.some(result => result.status === "rejected")) {
		if (outcome === "live") {
			logger.warn("Managed routing: reservation renewal could not be confirmed");
			return;
		}
		throw new ManagedRoutingError(
			"Could not confirm every reservation. Check the routing policy and reconcile outstanding holds before retrying.",
		);
	}
}

async function settleOne(
	argv: readonly string[],
	hold: string,
	outcome: HoldOutcome,
	paired: boolean,
	extra?: SettleExtra,
): Promise<void> {
	try {
		const ack = await runReconciledPolicyOperation(argv, {
			op: "settle",
			hold,
			outcome,
			...(extra?.confirmedExit ? { confirmedExit: true } : {}),
			...(extra?.notLaunched ? { notLaunched: true } : {}),
			...(extra?.preSpendUnavailable ? { preSpendUnavailable: true } : {}),
			...(extra?.unavailableReason ? { unavailableReason: extra.unavailableReason } : {}),
		});
		const expected = outcome === "refused-pre-spend" ? "released" : outcome === "live" ? "live" : "spent";
		if (
			paired &&
			(ack.hold !== hold ||
				typeof ack.changed !== "boolean" ||
				(ack.state !== expected && !(outcome === "abandoned" && ack.state === "abandoned")))
		) {
			throw new ManagedRoutingError("Routing policy did not acknowledge the hold state.");
		}
	} catch (error) {
		if (paired) throw error;
		logger.warn("Managed routing: hold settlement failed", { outcome });
	}
}

/**
 * The tail of each hold's settlement queue. Settlements are separate policy processes, so a live
 * renewal started just before its child ended could otherwise land after the final `spent` and
 * leave the hold live; each hold's settlements apply in the order they were made.
 */
const settlementTails = new Map<string, Promise<void>>();

function settleInOrder(hold: string, settle: () => Promise<void>): Promise<void> {
	const next = (settlementTails.get(hold) ?? Promise.resolve()).then(settle);
	const tail = next.catch(() => {});
	settlementTails.set(hold, tail);
	void tail.then(() => {
		if (settlementTails.get(hold) === tail) settlementTails.delete(hold);
	});
	return next;
}

/** Settle every hold of `authorization`. */
export async function settleHolds(
	root: ManagedRoot,
	authorization: ManagedAuthorization,
	outcome: HoldOutcome,
	extra?: SettleExtra,
): Promise<void> {
	if (authorization.kind === "route") await settleHoldIds(root, authorization.holds, outcome, extra);
}

/** A released item that will never run: its holds settle `refused-pre-spend` and its row claims go back. */
export async function discardPreparedSpawn(prepared: PreparedManagedSpawn): Promise<void> {
	if (prepared.authorization.kind === "route") {
		const key = (prepared.authorization.remote ?? prepared.authorization.hostExec)?.requestKey;
		if (key) prepared.root.hostExec?.cancel(key, key);
	}
	// The journal decides whether this attempt is still the live one: a phase that already ended it owns its holds.
	const attempt = prepared.attempt;
	if (attempt) {
		const settled = prepared.root.journal.settle(attempt.id, { state: "failed", reason: "refused before it ran" });
		if (!settled.applied && settled.known) return;
	}
	prepared.releaseRows();
	await settleHolds(prepared.root, prepared.authorization, "refused-pre-spend", { notLaunched: true });
}

/**
 * Settle a managed item once its run ended: judge the serving evidence, record the attempt in the
 * journal, give the rows of a failed or cancelled attempt back (only those are replaceable) and settle
 * the holds. Returns the result's `managed` block. A late settlement of an attempt the phase already
 * ended (or replaced) changes nothing, including its holds.
 */
export async function finishManagedSpawn(
	prepared: PreparedManagedSpawn,
	outcome: {
		spendPossible: boolean;
		result?: SettledResult & Pick<SingleResult, "requests" | "usage">;
		failure?: string;
	},
): Promise<ManagedResultBlock | undefined> {
	const { authorization, attempt, root } = prepared;
	if (authorization.kind !== "route") return undefined;
	const { result } = outcome;
	if (result?.unconfirmed) {
		// The child may still run elsewhere: the reservation is spent, and the attempt keeps its rows until
		// the host proves its end (`./remote-child`) or the owner rebinds the phase.
		if (attempt) {
			root.journal.abandonRemote(attempt.id);
			// The journal alone claims the rows from here, so ending the attempt there is all that frees them.
			prepared.releaseRows();
		}
		await settleHolds(root, authorization, "spent");
		// After the one charge: an end already in hand must not free the rows before it.
		if (attempt) void retireLateRemote(root, attempt.id);
		return managedResultBlock(authorization, "unverified", result, true);
	}
	const verdict = result
		? judgeServing(authorization, result)
		: { state: "failed" as const, reason: outcome.failure ?? "the attempt ended without a result" };
	if (authorization.harness === "antigravity" && verdict.state === "verified") {
		const native = attempt && root.journal.attempt(attempt.id);
		if (
			!outcome.spendPossible ||
			(attempt && (!native?.spent || !native.child || native.child !== result?.managedEvidence?.sessionId))
		) {
			verdict.state = "unverified";
			verdict.reason = "Missing native Antigravity spend or session confirmation";
		}
	}
	if (authorization.hostTask && verdict.state === "verified") {
		const native = attempt && root.journal.attempt(attempt.id);
		if (!native?.spent || !native.child || native.child !== result?.managedEvidence?.sessionId) {
			verdict.state = "unverified";
			verdict.reason = "Missing native dispatch or mismatched child session";
		}
	}
	const state: ManagedResultBlock["state"] = verdict.state;
	const isReviewRole =
		REVIEW_ROLES.has(authorization.agent) &&
		(authorization.decision?.class === undefined || authorization.decision.class === "reviews");
	const hasAnyUsage =
		(result?.requests ?? 0) > 0 ||
		(result?.usage !== undefined &&
			(result.usage.input > 0 ||
				result.usage.output > 0 ||
				result.usage.cacheRead > 0 ||
				result.usage.cacheWrite > 0 ||
				result.usage.totalTokens > 0));
	const confirmedPreSpendReason =
		isReviewRole &&
		!outcome.spendPossible &&
		state === "failed" &&
		result !== undefined &&
		!result.aborted &&
		!result.unconfirmed &&
		!result.unverified &&
		!hasAnyUsage &&
		!result.managedEvidence?.served &&
		result.managedEvidence?.preSpendUnavailable === true
			? canonicalReviewUnavailableReason(result.managedEvidence.unavailableReason)
			: undefined;
	const terminal = outcome.spendPossible ? "spent" : "refused-pre-spend";
	const settleExtra: SettleExtra | undefined = outcome.spendPossible
		? undefined
		: {
				notLaunched: true,
				...(confirmedPreSpendReason
					? { preSpendUnavailable: true as const, unavailableReason: confirmedPreSpendReason }
					: {}),
			};
	if (root.protocol === 2) {
		if (attempt && root.journal.attempt(attempt.id)?.state !== "active") {
			throw new ManagedRoutingError(
				"This managed attempt has ended or its outcome is unknown; its result cannot verify work.",
			);
		}
		try {
			await settleHolds(root, authorization, terminal, settleExtra);
		} catch (error) {
			if (attempt)
				root.journal.settle(attempt.id, { state: "unverified", reason: "Missing hold settlement acknowledgement" });
			throw error;
		}
	}
	if (attempt) {
		const settled = root.journal.settle(attempt.id, {
			state: verdict.state,
			served: result?.managedEvidence?.served ?? null,
			...(result?.managedEvidence?.sessionId ? { child: result.managedEvidence.sessionId } : {}),
			...(verdict.reason ? { reason: verdict.reason } : {}),
		});
		// An attempt this journal never recorded belongs to another session transcript: its holds still settle below.
		if (!settled.applied && root.protocol === 2)
			throw new ManagedRoutingError("This managed attempt has ended; its result cannot verify work.");
		if (!settled.applied && settled.known) {
			return managedResultBlock(
				authorization,
				settled.state === "active" || settled.state === "unknown" ? "abandoned" : settled.state,
				result ?? { requests: 0, usage: undefined },
				outcome.spendPossible,
			);
		}
		if (verdict.state === "failed" || verdict.state === "cancelled") prepared.releaseRows();
	}
	if (!attempt && !outcome.spendPossible) prepared.releaseRows();
	if (root.protocol === 1) void settleHolds(root, authorization, terminal, settleExtra);
	const block = managedResultBlock(
		authorization,
		state,
		result ?? { requests: 0, usage: undefined },
		outcome.spendPossible,
	);
	return confirmedPreSpendReason
		? { ...block, preSpendUnavailable: true, unavailableReason: confirmedPreSpendReason }
		: block;
}

/** End a denied attempt without surrendering the item to another caller during the handoff. */
export async function replaceRejectedSpawn(
	prepared: PreparedManagedSpawn,
	child: string,
	reason: string,
	signal: AbortSignal,
): Promise<PreparedManagedSpawn> {
	const { authorization, root, attempt, replace } = prepared;
	if (authorization.kind !== "route" || !replace) throw new ManagedRoutingError("No replacement authorized.");
	const confirmedReviewReason = authorization.reviewRetry ? canonicalReviewUnavailableReason(reason) : undefined;
	if (authorization.reviewRetry && !confirmedReviewReason) {
		throw new ManagedRoutingError(
			`Review replacement requires a confirmed pre-spend unavailability reason, got ${JSON.stringify(reason)}.`,
		);
	}
	const denied = (authorization.decision ??= {});
	denied.reason = `${denied.reason ?? authorization.route} (${reason}, not served)`;
	if (attempt) {
		const ended = root.journal.settle(attempt.id, {
			state: "failed",
			served: null,
			...(child ? { child } : {}),
			reason,
		});
		if (!ended.applied) throw new ManagedRoutingError("This managed attempt is no longer current.");
	}
	try {
		if (confirmedReviewReason !== undefined) {
			await settleHolds(root, authorization, "refused-pre-spend", {
				...(authorization.harness === "antigravity" ? { notLaunched: true as const } : {}),
				preSpendUnavailable: true,
				unavailableReason: confirmedReviewReason,
			});
		} else {
			await settleHolds(root, authorization, "spent");
		}
		if (attempt) await root.journal.durable();
		signal.throwIfAborted();
		const next = await replace(signal);
		if (next.authorization.kind !== "route") throw new ManagedRoutingError("Replacement lost its authorization.");
		const decision = (next.authorization.decision ??= {});
		decision.reason = `${denied.reason} → ${decision.reason ?? next.authorization.route}`;
		return next;
	} catch (error) {
		prepared.releaseRows();
		throw error;
	}
}

/** Renew `authorization`'s holds while its child runs; returns the stop. */
export function renewHoldsWhileLive(root: ManagedRoot, authorization: ManagedAuthorization): () => void {
	if (authorization.kind !== "route" || authorization.holds.length === 0) return () => {};
	const timer = setInterval(() => void settleHolds(root, authorization, "live"), managedPolicyLimits.liveRenewalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

/**
 * Run new work on a live managed child under `authorization` (a workpool follow-up turn): its holds renew
 * while the turn runs, then settle `refused-pre-spend` when a routing refusal stopped the turn before it
 * ran (a missing or mismatched authorization), else `spent`.
 */
export async function runAuthorizedFollowUp<T>(
	root: ManagedRoot,
	authorization: ManagedRouteAuthorization,
	turn: () => Promise<T>,
): Promise<T> {
	const stopRenewal = renewHoldsWhileLive(root, authorization);
	let outcome: HoldOutcome = "spent";
	try {
		return await turn();
	} catch (error) {
		if (isManagedRoutingError(error)) outcome = "refused-pre-spend";
		throw error;
	} finally {
		stopRenewal();
		const extra = outcome === "refused-pre-spend" ? { notLaunched: true as const } : undefined;
		if (root.protocol === 2) await settleHolds(root, authorization, outcome, extra);
		else void settleHolds(root, authorization, outcome, extra);
	}
}

/**
 * Judge a settled follow-up turn against its serving evidence like any item and attach the `managed`
 * block to its result. A follow-up is no journaled attempt, so it never covers a plan row.
 */
export function attachManagedBlock<T extends SettledResult & Pick<SingleResult, "requests" | "usage" | "managed">>(
	authorization: ManagedRouteAuthorization,
	result: T,
): T {
	result.managed = managedResultBlock(authorization, judgeServing(authorization, result).state, result);
	return result;
}

/**
 * The binding of `cwd` and its wire form. The policy owns the generation (it changes only on a rebind);
 * a retry reclaims a row by naming the ended attempt's hold in `replaces` (`wireItem`).
 */
function dispatchBinding(root: ManagedRoot, cwd: string) {
	const binding = root.bindings.get(cwd);
	if (!binding) return { binding: undefined, wire: null };
	return {
		binding,
		wire: {
			cwd: binding.cwd,
			path: binding.path,
			phase: binding.phase,
			digest: binding.digest,
			generation: binding.generation,
			unclaimedRows: root.unclaimedRows(binding),
		},
	};
}

/**
 * Send one `dispatch` and accept its answer, or throw. Every hold an answer the engine rejects names
 * (invalid, another protocol) settles `refused-pre-spend`; a call aborted while the policy ran replays
 * the identical (idempotent) operation in the background to learn and release what it reserved.
 */
async function dispatchDecisions(
	root: ManagedRoot,
	payload: Record<string, unknown>,
	context: DispatchContext,
	signal: AbortSignal | undefined,
): Promise<ManagedRouteAuthorization[]> {
	const task = root.tasks.get(context.call);
	if (task?.grant) {
		task.check();
		return authorizeGrantedChild(task.grant, context);
	}
	const policy = root.argv();
	// Preserve the v2 body. An older CLI cannot parse the paired launch flags,
	// even if the installed binary changed after the host capability probe.
	const argv = task ? [...policy.slice(0, -2), "--managed-tasks", "2", "--protocol", "2"] : policy;
	task?.check();
	let answer: Record<string, unknown>;
	try {
		// Finish an in-flight host allocation even if revoked: we need the exact
		// answer to release every hold without relying on a now-stale index.
		answer = await runReconciledPolicyOperation(argv, payload, task ? undefined : signal);
	} catch (error) {
		if (error instanceof PolicyProtocolError) {
			await settleHoldIds(root, holdIdsIn(error.answer), "refused-pre-spend", { notLaunched: true });
		} else if (!task && signal?.aborted) {
			const release = runReconciledPolicyOperation(argv, payload).then(replayed =>
				settleHoldIds(root, holdIdsIn(replayed), "refused-pre-spend", { notLaunched: true }),
			);
			if (root.protocol === 2) await release;
			else
				void release.catch(replayError =>
					logger.warn("Managed routing: could not release an aborted dispatch", { error: String(replayError) }),
				);
		}
		throw error;
	}
	try {
		signal?.throwIfAborted();
		if (task && answer.managedTasks !== 2)
			throw new ManagedRoutingError("The policy does not support managed tasks.");
		task?.check();
		return authorizationsFromAnswer(answer, context);
	} catch (error) {
		await settleHoldIds(root, holdIdsIn(answer), "refused-pre-spend", { notLaunched: true });
		throw error;
	}
}

/** Why a row claim or root-level eval spawn is not allowed now; undefined when it is. */
function rowProblem(
	root: ManagedRoot,
	session: ToolSession,
	spec: ManagedSpawnSpec,
	policy: EffectiveSubagentPolicy,
	bound: boolean,
): string | undefined {
	const rootSession = (session.taskDepth ?? 0) === 0;
	if (!spec.rows?.length) {
		if (bound && rootSession && spec.request.invocationKind === "eval") {
			return "A plan phase is bound: implement its rows through task items with `rows`, not eval agent()/workpool().";
		}
		return undefined;
	}
	if (!rootSession) return "Only the root session can claim plan rows.";
	if (spec.request.invocationKind !== "task" || policy.agentName !== ROW_AGENT) {
		return `Only \`${ROW_AGENT}\` items can claim plan rows; reviews, scouts and other agents keep their ordinary tier.`;
	}
	if (!spec.rows.every(row => Number.isSafeInteger(row) && row >= 1)) return "`rows` must be one-based row numbers.";
	if (!bound) {
		return root.armed
			? "Plan execution is armed but no phase is bound. Call begin_plan_phase(path, phase) before claiming rows."
			: "No plan phase is bound. Call begin_plan_phase(path, phase) before claiming rows.";
	}
	const binding = root.bindings.get(session.cwd);
	if (!binding) return undefined;
	return root.restoreProblem(session.cwd) ?? root.pauseReason(binding, spec.rows);
}

/** The wire form of one dispatch item: row work carries only its rows; the bound rows decide the rest (B4). */
function wireItem(item: DispatchItemContext, request: StructuredSubagentRequest): Record<string, unknown> {
	if (item.rows) return { item: item.item, agent: item.agent, rows: item.rows };
	const effort = item.pinLevel
		? POLICY_EFFORT[item.pinLevel]
		: request.effort !== undefined
			? CALLER_EFFORT[request.effort]
			: undefined;
	return {
		item: item.item,
		agent: item.agent,
		...(item.pin ? { pin: item.pin, ...(item.ownerPin ? { ownerPin: true } : {}) } : {}),
		...(item.taskClass ? { taskClass: item.taskClass } : {}),
		...(effort ? { effort } : {}),
	};
}

/** Why no route was offered for `agents`, and the one corrective action. */
function noOfferHint(agents: readonly string[]): string {
	if (agents.some(agent => Object.hasOwn(SPECIALIST_AGENTS, agent))) {
		return "No eligible visual model with tools. Check sign-in, effort, task.perCallModelAllow and Model of Last Resort in Settings › Models.";
	}
	return `No route is offered for ${agents.join(", ")} (no-grant): no signed-in chat model passes task.perCallModelAllow and the effort ceiling. Sign in to a subscription in Borg Settings › Accounts, or widen task.perCallModelAllow in ~/.omp/agent/config.yml.`;
}

/**
 * Run the barrier for `specs` and return every item prepared, or throw a {@link ManagedRoutingError}
 * (nothing released, every hold settled and every row claim undone).
 */
interface Preparation {
	root: ManagedRoot;
	session: ToolSession;
	call: string;
	specs: readonly ManagedSpawnSpec[];
	deps: ManagedPreparationDeps;
	signal?: AbortSignal;
}

/** Release the initial batch atomically. Each replacement retains just one item's in-flight claim. */
export function prepareManagedSpawns(args: Preparation): Promise<PreparedManagedSpawn[]> {
	let attempt = 1;
	return prepare(args, () => ++attempt);
}

interface HostInventorySnapshot {
	capToken: string;
	offers: RpcHostExecOffer[];
	managedOffersByAgent: Map<string, ManagedOffer[]>;
}

interface Replacement {
	previous: ManagedRouteAuthorization;
	remaining: Map<string, ManagedOffer>;
	approved: string;
	hostInventory?: HostInventorySnapshot;
	reviewPaths?: readonly string[];
}

/** Validates that `candidatePath` is an existing, readable directory and returns its canonical realpath. */
async function validateCanonicalReviewDirectory(candidatePath: string): Promise<string> {
	let stat: Stats;
	try {
		stat = await fs.stat(candidatePath);
	} catch {
		throw new ManagedRoutingError(
			`Authorized review path is missing or unreadable before dispatch: ${candidatePath}`,
		);
	}
	if (!stat.isDirectory()) {
		throw new ManagedRoutingError(`Authorized review path is not a directory: ${candidatePath}`);
	}
	try {
		await fs.access(candidatePath, fs.constants.R_OK | fs.constants.X_OK);
		await fs.readdir(candidatePath);
		return await fs.realpath(candidatePath);
	} catch {
		throw new ManagedRoutingError(`Authorized review path is unreadable before dispatch: ${candidatePath}`);
	}
}

/**
 * Resolves canonical, prevalidated, immutable `reviewPaths` strictly for nonisolated, read-only,
 * local managed review roles. Only directories active in `session.additionalDirectories` AND
 * authorized by `session.settings.grantAuthority()` (operator/host layers, never project settings
 * or prompt text) qualify. Unreadable snapshots and ambiguous aliases fail before spend.
 */
async function resolveAuthorizedReviewPaths(
	session: ToolSession,
	policy: EffectiveSubagentPolicy,
	request: StructuredSubagentRequest,
	priorReviewPaths?: readonly string[],
): Promise<readonly string[] | undefined> {
	if (
		!REVIEW_ROLES.has(policy.agentName) ||
		!isNativeAgyReadOnlyCandidate(policy, request) ||
		policy.isIsolated === true ||
		request.isolation?.requested === true
	) {
		return undefined;
	}
	if (priorReviewPaths !== undefined) {
		for (const canonical of priorReviewPaths) {
			const resolved = await validateCanonicalReviewDirectory(canonical);
			if (resolved !== canonical) {
				throw new ManagedRoutingError(`Authorized review path alias changed before replacement: ${canonical}`);
			}
		}
		return Object.freeze([...priorReviewPaths]);
	}
	const sessionDirs = session.additionalDirectories ?? [];
	if (sessionDirs.length === 0) return undefined;
	const authority =
		typeof session.settings?.grantAuthority === "function" ? session.settings.grantAuthority() : undefined;
	if (!authority) return undefined;
	const authorizedRaw = cfgWorkspaceAdditionalDirectories.get(authority);
	if (authorizedRaw.length === 0) return undefined;
	const sessionDirSet = new Set(sessionDirs.map(dir => normalizeWorkspaceDirectory(dir, session.cwd)));
	let canonicalCwd: string;
	try {
		canonicalCwd = await fs.realpath(session.cwd);
	} catch {
		canonicalCwd = path.resolve(session.cwd);
	}
	const canonicalPaths: string[] = [];
	const seenCanonical = new Map<string, string>();
	for (const rawAuth of authorizedRaw) {
		const normalized = normalizeWorkspaceDirectory(rawAuth, session.cwd);
		if (!sessionDirSet.has(normalized)) continue;
		const canonical = await validateCanonicalReviewDirectory(normalized);
		if (canonical === canonicalCwd) continue;
		const priorSpelling = seenCanonical.get(canonical);
		if (priorSpelling !== undefined) {
			if (priorSpelling !== normalized) {
				throw new ManagedRoutingError(
					`Ambiguous review path alias: ${JSON.stringify(priorSpelling)} and ${JSON.stringify(normalized)} resolve to the same directory.`,
				);
			}
			continue;
		}
		seenCanonical.set(canonical, normalized);
		canonicalPaths.push(canonical);
	}
	return canonicalPaths.length > 0 ? Object.freeze(canonicalPaths) : undefined;
}

const identity = (offer: ManagedOffer | ManagedRouteAuthorization) => `${offer.route}\0${offer.pool ?? ""}`;

/** The hook accepted a specific task and agent, not arbitrary new permissions on rediscovery. */
function approval(policy: EffectiveSubagentPolicy): string {
	const { discovery, modelOverride, modelRole, perCallModelGrants, parentActiveModelPattern, effort, ...contract } =
		policy;
	return JSON.stringify(contract);
}

async function prepare(
	args: Preparation,
	nextAttempt: () => number,
	retry?: Replacement,
): Promise<PreparedManagedSpawn[]> {
	const { root, session, call, specs, deps, signal } = args;
	signal?.throwIfAborted();
	const task = root.tasks.get(call);
	if (root.executionOnly && (!task || session.systemJob || (session.taskDepth ?? 0) !== 0))
		throw new ManagedRoutingError("A fresh host admission is required for this work.");
	task?.check();
	const number = retry ? nextAttempt() : 1;
	const cwd = session.cwd;
	const policies: EffectiveSubagentPolicy[] = [];
	for (const spec of specs) {
		if (spec.request.model !== undefined) {
			throw new ManagedRoutingError("A managed session does not accept a host-chosen subagent model.");
		}
		policies.push(spec.policy ?? (await deps.resolve(spec.request)));
	}
	if (root.writePolicy === "read-only-strict") {
		for (const [index, spec] of specs.entries()) {
			const policy = policies[index]!;
			const violation = strictReadOnlyViolation(
				policy.agentName,
				policy.effectiveAgent.tools ?? policy.agent.tools,
				spec.request.isolation?.requested === true || policy.isIsolated === true,
				policy.effectiveAgent.spawns ?? policy.agent.spawns,
				spec.request.customTools,
			);
			if (violation) throw new ManagedRoutingError(violation);
		}
	}
	const { binding, wire: bindingWire } = dispatchBinding(root, cwd);
	const authorizations: Array<ManagedAuthorization | undefined> = [];
	const routeIndexes: number[] = [];
	for (const [index, spec] of specs.entries()) {
		const policy = policies[index]!;
		const exemption = managedExemption(session, policy, root);
		if (exemption) {
			authorizations.push({ kind: "exempt", agent: policy.agent.name, reason: exemption });
			continue;
		}
		authorizations.push(undefined);
		if (
			root.protocol === 2 &&
			Object.hasOwn(SPECIALIST_AGENTS, policy.agentName) &&
			(policy.agentName !== policy.agent.name ||
				(policy.agent.source !== "user" && policy.agent.source !== "bundled") ||
				(session.getSessionAgents?.() ?? []).includes(policy.agent))
		) {
			throw new ManagedRoutingError("Managed specialists require a bundled or trusted user definition.");
		}
		// Managed-blocked: the host's reason refuses every ordinary delegation before anything else.
		if (root.blocked !== undefined) {
			throw new ManagedRoutingError(`Managed routing is blocked: ${root.blocked}`, { category: "blocked" });
		}
		const problem = rowProblem(root, session, spec, policy, binding !== undefined);
		if (problem) throw new ManagedRoutingError(problem);
		if (!perCallModelEnabled(session.settings, spec.request.invocationKind)) {
			throw new ManagedRoutingError(
				`Managed routing needs per-call model selection, but task.perCallModel does not allow ${spec.request.invocationKind} calls. Ask the owner to enable it.`,
			);
		}
		routeIndexes.push(index);
	}
	const itemRows = specs.map((spec, index) => (routeIndexes.includes(index) ? (spec.rows ?? []) : []));
	const releaseAllRows =
		binding === undefined || retry
			? () => {}
			: root.claimRows(
					binding,
					routeIndexes.map(index => itemRows[index]!),
				);
	if (typeof releaseAllRows === "string") throw new ManagedRoutingError(`Row claim refused: ${releaseAllRows}.`);
	const rowRelease = (index: number) => () => {
		if (binding && itemRows[index]!.length > 0) root.releaseRows(binding, itemRows[index]!);
	};

	const attempts: Array<ManagedAttempt | undefined> = [];
	const originals = new Map<string, ManagedOffer[]>();
	let hostInventory: HostInventorySnapshot | undefined = retry?.hostInventory;
	try {
		if (routeIndexes.length > 0) {
			if (!hostInventory && root.protocol === 2 && root.hostExec?.isEnabled) {
				try {
					const reply = await root.hostExec.inventory(signal);
					hostInventory = {
						capToken: reply.capToken,
						offers: Array.isArray(reply.offers) ? reply.offers : [],
						managedOffersByAgent: new Map(),
					};
				} catch (error) {
					logger.warn("Managed routing: host Antigravity inventory pull failed; continuing with OMP offers", {
						error: error instanceof Error ? error.message : String(error),
					});
					hostInventory = { capToken: "", offers: [], managedOffersByAgent: new Map() };
				}
			}
			const offersByAgent = new Map<string, ManagedOffer[]>();
			const items: DispatchItemContext[] = [];
			const overrides = cfgTaskAgentModelOverrides.get(session.settings);
			for (const index of routeIndexes) {
				const spec = specs[index]!;
				const policy = policies[index]!;
				let offers = offersByAgent.get(policy.agentName);
				if (!offers) {
					// One inventory answers every item of an agent, so one item with images narrows it for all of them.
					const images = routeIndexes.some(
						i => policies[i]!.agentName === policy.agentName && specs[i]!.request.images?.length,
					);
					offers = await buildAgentOffers(session, policy, root.protocol === 2, images);
					const allEligibleForHost =
						// The native Antigravity bridge carries text only.
						!images &&
						hostInventory !== undefined &&
						hostInventory.offers.length > 0 &&
						routeIndexes
							.filter(i => policies[i]!.agentName === policy.agentName)
							.every(i => nativeAgyModeForCandidate(policies[i]!, specs[i]!.request) !== null);
					if (allEligibleForHost && hostInventory) {
						// Freeze generated ManagedOffer IDs per agent inside the snapshot so retries preserve offer IDs.
						let frozenHostOffers = hostInventory.managedOffersByAgent.get(policy.agentName);
						if (!frozenHostOffers) {
							frozenHostOffers = filterHostOffersForAgent(hostInventory.offers, session, policy, spec.request);
							hostInventory.managedOffersByAgent.set(policy.agentName, frozenHostOffers);
						}
						offers = [...offers, ...frozenHostOffers];
					}
					if (task) offers = offers.filter(isHostTaskOffer);
					offersByAgent.set(policy.agentName, offers);
				}
				if (root.protocol === 2 && !retry) originals.set(spec.item, offers);
				if (retry) {
					// Only the affected item is narrowed. Pending rows still see the full current inventory.
					// A before-prompt AGY review refusal has no live OMP session yet, so it may fall over to an OMP
					// review offer; an in-session OMP refusal never switches into AGY.
					const allowCrossHarnessToOmp =
						retry.previous.harness === "antigravity" && retry.previous.reviewRetry !== undefined;
					offers = offers.filter(candidate => {
						if (
							candidate.harness !== retry.previous.harness &&
							!(allowCrossHarnessToOmp && candidate.harness === "omp")
						)
							return false;
						const prior = retry.remaining.get(identity(candidate));
						if (!prior || prior.displayName !== candidate.displayName) return false;
						if (candidate.credentials?.identityKeys.some(key => !prior.credentials?.identityKeys.includes(key)))
							return false;
						if (Boolean(candidate.credentials) !== Boolean(prior.credentials)) return false;
						return candidate.levels.every(level => prior.levels.includes(level));
					});
				}
				// Row work takes its class, model, and effort from the bound rows, never from caller overrides.
				const override = task?.itemOverrides?.[Number(spec.item)];
				if (
					spec.rows?.length &&
					(spec.request.perCallModel !== undefined ||
						spec.request.taskClass !== undefined ||
						spec.request.effort !== undefined ||
						override?.model !== undefined ||
						override?.taskClass !== undefined ||
						override?.effort !== undefined)
				) {
					throw new ManagedRoutingError(
						"Row work takes its class, model, and effort from the bound plan rows; omit model, taskClass, and effort.",
					);
				}
				const mentionPin = ownerPin(session, policy);
				const requestedModel = override?.model?.trim() ?? spec.request.perCallModel?.trim();
				const requestedTaskClass = override?.taskClass?.trim() ?? spec.request.taskClass?.trim();
				const allowPins = task ? task.allowChatModelPins : root.allowChatModelPins;
				const itemIntent: Partial<DispatchItemContext> = spec.rows?.length
					? { rows: spec.rows }
					: mentionPin
						? mentionPin
						: requestedModel
							? {
									pin: requestedModel,
									...(allowPins && !REVIEW_ROLES.has(policy.agentName) ? { ownerPin: true } : {}),
									...(override?.effort ? { pinLevel: override.effort } : {}),
								}
							: {
									...(requestedTaskClass ? { taskClass: requestedTaskClass } : {}),
									...(override?.effort ? { pinLevel: override.effort } : {}),
								};
				items.push({
					item: spec.item,
					agent: policy.agentName,
					offers,
					...itemIntent,
				});
			}
			// The bound phase's rows outside this batch are judged on the row agent's inventory: the policy
			// refuses a batch that leaves them pending without it (a reviewer/scout batch mid-phase).
			if (bindingWire && !offersByAgent.has(ROW_AGENT)) {
				const batchRows = new Set(routeIndexes.flatMap(index => itemRows[index]!));
				if (bindingWire.unclaimedRows.some(row => !batchRows.has(row))) {
					const rowPolicy = await deps.resolve({
						session,
						invocationKind: "task",
						assignment: "",
						agent: ROW_AGENT,
					});
					const rowOffers = await buildAgentOffers(session, rowPolicy, root.protocol === 2);
					let frozenRowHostOffers: ManagedOffer[] = [];
					if (hostInventory?.offers.length && nativeAgyModeForCandidate(rowPolicy) !== null) {
						let cached = hostInventory.managedOffersByAgent.get(ROW_AGENT);
						if (!cached) {
							cached = filterHostOffersForAgent(hostInventory.offers, session, rowPolicy);
							hostInventory.managedOffersByAgent.set(ROW_AGENT, cached);
						}
						frozenRowHostOffers = cached;
					}
					const pendingOffers = [...rowOffers, ...frozenRowHostOffers];
					offersByAgent.set(ROW_AGENT, task ? pendingOffers.filter(isHostTaskOffer) : pendingOffers);
				}
			}
			const rootId = session.getRootSessionId?.() ?? session.getSessionId?.() ?? "";
			if (
				retry &&
				(items.length !== 1 || retry.previous.root !== rootId || items[0]!.agent !== retry.previous.agent)
			) {
				throw new ManagedRoutingError("The authorized request changed during replacement.");
			}
			const coordinatorEdited = !task && binding ? root.coordinatorEdited(binding) : false;
			const payload = {
				op: "dispatch",
				root: rootId,
				call,
				attempt: number,
				...(root.protocol === 2 && !task && coordinatorEdited ? { coordinatorEdited: true } : {}),
				...(retry
					? { retry: { previous: retry.previous.attempt, offers: items[0]!.offers.map(o => o.offer) } }
					: {}),
				sessionHarness: task?.origin ?? "omp",
				binding: bindingWire,
				items: items.map((item, position) => {
					const wire = wireItem(item, specs[routeIndexes[position]!]!.request);
					const replaces =
						binding && item.rows
							? (retry?.previous.holds ?? root.journal.replaceableHolds(binding, item.rows))
							: [];
					return replaces.length > 0 ? { ...wire, replaces } : wire;
				}),
				agents: Object.fromEntries(
					[...offersByAgent].map(([agent, offers]) => [
						agent,
						{
							offers: offers.map(({ credentials: _credentials, ...offer }) => offer),
							override: Object.hasOwn(overrides, agent) ? overrides[agent] : null,
						},
					]),
				),
			};
			let decided: ManagedRouteAuthorization[];
			try {
				decided = await dispatchDecisions(
					root,
					payload,
					{ root: rootId, cwd, call, attempt: number, items },
					signal,
				);
			} catch (error) {
				const unoffered = [...offersByAgent].filter(([, offers]) => offers.length === 0).map(([agent]) => agent);
				if (error instanceof ManagedRoutingError && unoffered.length > 0) {
					throw new ManagedRoutingError(`${error.message}\n${noOfferHint(unoffered)}`, {
						cause: error,
						category: error.category === "policy-refused" ? "no-eligible-route" : error.category,
					});
				}
				throw error;
			}
			for (const [position, index] of routeIndexes.entries()) authorizations[index] = decided[position];
			if (retry) {
				const nextDecision = decided[0];
				const priorAuthority = retry.previous.retry ?? retry.previous.reviewRetry;
				const nextAuthority = nextDecision?.retry ?? nextDecision?.reviewRetry;
				if (
					!nextDecision ||
					nextDecision.holds.some(h => retry.previous.holds.includes(h)) ||
					(retry.previous.retry !== undefined && nextDecision.reviewRetry !== undefined) ||
					(retry.previous.reviewRetry !== undefined && nextDecision.retry !== undefined) ||
					(nextAuthority !== undefined && nextAuthority.digest !== priorAuthority?.digest)
				) {
					throw new ManagedRoutingError("Replacement did not match the prior assignment or used stale holds.");
				}
			}
			// Every item that claims rows is a journaled attempt from here on.
			if (binding) {
				// end_plan_phase (or a rebind to another phase) may have run while the policy decided: that
				// batch belongs to no live phase and must not start; its holds settle below.
				// The whole binding identity must still hold, the generation included: a rebind that ran meanwhile
				// abandoned these holds, so this batch's authorizations are void.
				const current = root.bindings.get(cwd);
				if (
					current?.digest !== binding.digest ||
					current.phase !== binding.phase ||
					current.path !== binding.path ||
					current.generation !== binding.generation
				) {
					throw new ManagedRoutingError(
						"The plan phase was ended or changed while this batch was being authorized; nothing was started. Call begin_plan_phase again.",
					);
				}
			}
			if (binding || task) {
				for (const index of routeIndexes) {
					const authorization = authorizations[index];
					const rows = specs[index]!.rows ?? [];
					if (authorization?.kind !== "route" || (!task && !rows.length)) continue;
					const attempt = root.journal.beginAttempt({
						binding,
						taskDigest: task?.digest,
						rows,
						call,
						item: specs[index]!.item,
						agent: policies[index]!.agentName,
						authorization,
					});
					attempts[index] = attempt;
					// The send gate reads the attempt's journal state through this id.
					authorizations[index] = {
						...authorization,
						journalAttempt: attempt.id,
						...(task ? { hostTask: true } : {}),
					};
				}
			}
		}
		const prepared = await releaseSpawns({
			root,
			session,
			specs,
			policies,
			authorizations: authorizations.map(authorization => authorization!),
			attempts,
			rowRelease,
			deps,
			retry,
			hostInventory,
			signal,
		});
		if (root.protocol === 2 && attempts.length) await root.journal.durable();
		task?.check();
		if (root.protocol === 2 && root.bindings.get(cwd) !== binding)
			throw new ManagedRoutingError("The bound phase changed during dispatch.");
		signal?.throwIfAborted();
		for (const index of routeIndexes) {
			const ready = prepared[index]!;
			const previous = ready.authorization;
			const { request, item, rows } = specs[index]!;
			const hasPinnedOverride =
				request.perCallModel !== undefined ||
				root.tasks.get(call)?.itemOverrides?.[Number(item)]?.model !== undefined;
			// A target settles each grant once; a refused remote child starts over as new work.
			const hasReplacementAuthority =
				previous.kind === "route" && (previous.retry !== undefined || previous.reviewRetry !== undefined);
			if (previous.kind !== "route" || !hasReplacementAuthority || previous.remote || hasPinnedOverride) continue;
			const approved = retry?.approved ?? approval(ready.policy);
			const carriedReviewPaths = retry?.reviewPaths ?? previous.hostExec?.reviewPaths;
			ready.replace = async signal => {
				if (root.bindings.get(cwd) !== binding || cwd !== session.cwd)
					throw new ManagedRoutingError("The phase changed before replacement.");
				const remaining = retry?.remaining ?? new Map(originals.get(item)!.map(o => [identity(o), o]));
				remaining.delete(identity(previous));
				const [next] = await prepare(
					{ root, session, call, specs: [{ request, item, rows }], deps, signal },
					nextAttempt,
					{
						previous,
						remaining,
						approved,
						hostInventory,
						...(carriedReviewPaths !== undefined ? { reviewPaths: carriedReviewPaths } : {}),
					},
				);
				return next!;
			};
		}
		return prepared;
	} catch (error) {
		releaseAllRows();
		// A refused batch never ran: its attempts end failed (replaceable), not active forever.
		for (const attempt of attempts) {
			if (attempt)
				root.journal.settle(attempt.id, { state: "failed", reason: "the batch was refused before any spend" });
		}
		await awaitManagedCleanup(
			authorizations.flatMap(authorization =>
				authorization?.kind === "route"
					? [settleHolds(root, authorization, "refused-pre-spend", { notLaunched: true })]
					: [],
			),
		);
		throw error;
	}
}

/**
 * Resolve every decision through the per-call grants, then run each spawn hook once (B1 item 4): no hook
 * sees a batch whose decisions are not all valid. Any refusal throws.
 */
async function releaseSpawns(args: {
	root: ManagedRoot;
	session: ToolSession;
	specs: readonly ManagedSpawnSpec[];
	policies: EffectiveSubagentPolicy[];
	authorizations: ManagedAuthorization[];
	/** Placement adds an attempt for each child that leaves this Mac without one. */
	attempts: Array<ManagedAttempt | undefined>;
	rowRelease: (index: number) => () => void;
	deps: ManagedPreparationDeps;
	retry?: Replacement;
	hostInventory?: HostInventorySnapshot;
	signal?: AbortSignal;
}): Promise<PreparedManagedSpawn[]> {
	const { root, session, specs, policies, authorizations, attempts, rowRelease, deps, hostInventory, signal } = args;
	const resolved: Array<{
		request: StructuredSubagentRequest;
		policy: EffectiveSubagentPolicy;
		selector?: string;
		authorization: ManagedAuthorization;
	}> = [];
	for (const [index, spec] of specs.entries()) {
		let authorization = authorizations[index]!;
		if (authorization.kind === "exempt") {
			resolved.push({ request: spec.request, policy: policies[index]!, authorization });
			continue;
		}
		const policy = policies[index];
		if (!policy) throw new ManagedRoutingError("Missing resolved subagent policy.");
		const reviewPaths = await resolveAuthorizedReviewPaths(session, policy, spec.request, args.retry?.reviewPaths);
		if (authorization.harness === "antigravity") {
			if (!root.hostExec?.isEnabled || !hostInventory?.capToken) {
				throw new ManagedRoutingError("Host execution is unavailable for native Antigravity dispatch.");
			}
			authorization = {
				...authorization,
				hostExec: {
					capToken: hostInventory.capToken,
					requestKey: crypto.randomUUID(),
					readOnly: isNativeAgyReadOnlyCandidate(policy, spec.request),
					...(reviewPaths?.length ? { reviewPaths } : {}),
				},
			};
		}
		const selector = authorizedSelector(authorization);
		const callerModel = spec.request.perCallModel?.trim();
		const matchesSlug =
			callerModel !== undefined &&
			!callerModel.includes("/") &&
			authorization.route.split("/").pop() === callerModel;
		if (
			callerModel !== undefined &&
			callerModel !== selector &&
			callerModel !== authorization.route &&
			!matchesSlug
		) {
			throw new ManagedRoutingError(
				`Task item ${spec.item} asked for model ${JSON.stringify(callerModel)}, but the routing policy assigned ${selector}. In a managed session omit \`model\`; the policy chooses it.`,
			);
		}
		const request: StructuredSubagentRequest = {
			...spec.request,
			perCallModel: selector,
			effort: undefined,
			managedSelector: true,
			...(authorization.harness === "antigravity" ? { managedHarness: "antigravity" as const } : {}),
		};
		resolved.push({ request, policy: await deps.resolve(request), selector, authorization });
	}
	const prepared: PreparedManagedSpawn[] = [];
	for (const [index, { request, policy, selector, authorization }] of resolved.entries()) {
		if (args.retry && (authorization.kind !== "route" || approval(policy) !== args.retry.approved)) {
			throw new ManagedRoutingError("The hook-approved agent or its permissions changed before replacement.");
		}
		const hookPolicy = args.retry ? policy : await deps.runHook(request, policy, authorization.kind === "route");
		if (root.writePolicy === "read-only-strict") {
			const violation = strictReadOnlyViolation(
				hookPolicy.agentName,
				hookPolicy.effectiveAgent.tools ?? hookPolicy.agent.tools,
				request.isolation?.requested === true || hookPolicy.isIsolated === true,
				hookPolicy.effectiveAgent.spawns ?? hookPolicy.agent.spawns,
				request.customTools,
			);
			if (violation) throw new ManagedRoutingError(violation);
		}
		prepared.push({
			authorization,
			...(selector ? { selector } : {}),
			policy: hookPolicy,
			root,
			releaseRows: rowRelease(index),
			...(attempts[index] ? { attempt: attempts[index] } : {}),
		});
	}
	await placeChildren(root, session, resolved, prepared, attempts, signal);
	// Prepare-all-before-spend barrier: every native Antigravity target must prepare cleanly before
	// any item in the batch (OMP or Gemini) is released to spend.
	const preparedHostKeys: string[] = [];
	try {
		for (const item of prepared) {
			const auth = item.authorization;
			if (auth.kind !== "route" || auth.harness !== "antigravity" || auth.remote || !auth.hostExec) continue;
			if (!root.hostExec?.isEnabled) {
				throw new ManagedRoutingError("Host execution disconnected before native target preparation.");
			}
			const reply = await root.hostExec.prepare(
				{
					requestKey: auth.hostExec.requestKey,
					root: auth.root,
					call: auth.call,
					item: auth.item,
					attempt: auth.attempt,
					agent: auth.agent,
					route: auth.route,
					...(auth.level ? { level: auth.level } : {}),
					pool: auth.pool,
					readOnly: auth.hostExec.readOnly,
					cwd: session.cwd,
					...(auth.hostExec.reviewPaths?.length ? { reviewPaths: [...auth.hostExec.reviewPaths] } : {}),
				},
				signal,
			);
			if (!reply.ok) {
				throw new ManagedRoutingError(
					`Native Antigravity target ${auth.route} failed pre-spend preparation: ${reply.error ?? "rejected by host"}`,
				);
			}
			preparedHostKeys.push(auth.hostExec.requestKey);
		}
	} catch (error) {
		for (const { authorization } of prepared) {
			if (authorization.kind === "route" && authorization.remote)
				preparedHostKeys.push(authorization.remote.requestKey);
		}
		for (const key of preparedHostKeys) {
			root.hostExec?.cancel(key, key);
		}
		throw error;
	}
	return prepared;
}

/**
 * Offer every authorized child to the host for another Mac and bind what it accepts. Runs once all
 * routes, rows and hooks are settled and before anything local is prepared. A child that leaves is
 * always a journaled attempt, so a lost reply survives a restart even outside a plan phase.
 */
async function placeChildren(
	root: ManagedRoot,
	session: ToolSession,
	resolved: ReadonlyArray<{ request: StructuredSubagentRequest }>,
	prepared: PreparedManagedSpawn[],
	attempts: Array<ManagedAttempt | undefined>,
	signal: AbortSignal | undefined,
): Promise<void> {
	if (root.protocol !== 2 || !root.hostExec?.remote) return;
	const indexes: number[] = [];
	const children: PlaceableChild[] = [];
	for (const [index, { authorization, policy }] of prepared.entries()) {
		// A granted child is already on its Mac.
		if (authorization.kind !== "route" || root.tasks.get(authorization.call)?.grant) continue;
		indexes.push(index);
		children.push({ request: resolved[index]!.request, policy, authorization });
	}
	const placements = await placeManagedChildren(root, session, children, signal);
	for (const [position, remote] of placements.entries()) {
		if (!remote) continue;
		const index = indexes[position]!;
		const item = prepared[index]!;
		const { hostExec: _local, ...authorization } = item.authorization as ManagedRouteAuthorization;
		let attempt = attempts[index];
		if (!attempt) {
			attempt = root.journal.beginAttempt({
				taskDigest: remote.requestKey,
				rows: [],
				call: authorization.call,
				item: authorization.item,
				agent: authorization.agent,
				authorization,
			});
			attempts[index] = attempt;
		}
		item.attempt = attempt;
		item.authorization = { ...authorization, journalAttempt: attempt.id, remote };
	}
}

/** Reservation settlement for a remote child whose end was read back later. */
export async function settleRecoveredHolds(
	root: ManagedRoot,
	attempt: Pick<ManagedAttempt, "holds">,
	spendPossible: boolean,
): Promise<void> {
	await settleHoldIds(
		root,
		attempt.holds,
		spendPossible ? "spent" : "refused-pre-spend",
		spendPossible ? undefined : { notLaunched: true },
	);
}

/**
 * A fresh authorization for new work on a live child (a workpool follow-up turn): one `dispatch`
 * whose only offer is the child's own route, level and pool, still offered under today's grants and
 * ceiling. A child whose route stopped qualifying is refused, never moved.
 */
export async function reauthorizeManagedChild(args: {
	root: ManagedRoot;
	session: ToolSession;
	childId: string;
	call: string;
	item: string;
	deps: Pick<ManagedPreparationDeps, "resolve">;
	signal?: AbortSignal;
}): Promise<ManagedRouteAuthorization> {
	const { root, session, childId, call, item, deps, signal } = args;
	if (root.executionOnly) throw new ManagedRoutingError("A follow-up requires a new host task.");
	if (root.blocked !== undefined) throw new ManagedRoutingError(`Managed routing is blocked: ${root.blocked}`);
	const prior = root.children.get(childId);
	if (!prior) {
		throw new ManagedRoutingError(
			`Managed routing has no authorization on record for subagent ${childId}; start a fresh task.`,
		);
	}
	const policy = await deps.resolve({ session, invocationKind: "eval", assignment: "", agent: prior.agent });
	if (root.writePolicy === "read-only-strict") {
		const violation = strictReadOnlyViolation(
			policy.agentName,
			policy.effectiveAgent.tools ?? policy.agent.tools,
			policy.isIsolated === true,
			policy.effectiveAgent.spawns ?? policy.agent.spawns,
		);
		if (violation) throw new ManagedRoutingError(violation);
	}
	const offer = (await buildAgentOffers(session, policy, root.protocol === 2)).find(
		candidate =>
			candidate.route === prior.route &&
			candidate.pool === prior.pool &&
			(prior.level === undefined ? candidate.levels.length === 0 : candidate.levels.includes(prior.level)),
	);
	// The new turn runs on the same Mac, whose offer the target proves again itself.
	if (!offer) {
		throw new ManagedRoutingError(
			`Subagent ${childId}'s route ${authorizedSelector(prior)} no longer qualifies (grants, effort ceiling or account changed); start a fresh task.`,
		);
	}
	const rootId = session.getRootSessionId?.() ?? session.getSessionId?.() ?? "";
	const overrides = cfgTaskAgentModelOverrides.get(session.settings);
	const items: DispatchItemContext[] = [{ item, agent: prior.agent, offers: [offer] }];
	const effort = prior.level === undefined ? undefined : POLICY_EFFORT[prior.level];
	const { credentials: _credentials, ...wireOffer } = offer;
	const reauthBinding = root.bindings.get(session.cwd);
	const [authorization] = await dispatchDecisions(
		root,
		{
			op: "dispatch",
			root: rootId,
			call,
			attempt: 1,
			...(root.protocol === 2 && reauthBinding && root.coordinatorEdited(reauthBinding)
				? { coordinatorEdited: true }
				: {}),
			...(root.protocol === 2 ? { continuation: true } : {}),
			sessionHarness: "omp",
			binding: dispatchBinding(root, session.cwd).wire,
			items: [{ item, agent: prior.agent, ...(effort ? { effort } : {}) }],
			agents: {
				[prior.agent]: {
					offers: [wireOffer],
					override: Object.hasOwn(overrides, prior.agent) ? overrides[prior.agent] : null,
				},
			},
		},
		{ root: rootId, cwd: session.cwd, call, attempt: 1, items },
		signal,
	);
	if (authorization!.level !== prior.level || authorization!.retry || authorization!.reviewRetry) {
		await settleHolds(root, authorization!, "refused-pre-spend", { notLaunched: true });
		throw new ManagedRoutingError(
			"A continuation requires the unchanged model and effort, without retry or review retry.",
		);
	}
	const next = prior.remote ? { ...authorization!, remote: prior.remote } : authorization!;
	root.children.set(childId, next);
	return next;
}
