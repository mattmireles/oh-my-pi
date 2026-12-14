/**
 * The managed batch barrier. For one call (a task batch, an eval `agent()`, a
 * workpool's first turn) it validates rows, builds offers, sends exactly one
 * `dispatch`, resolves every decision through the `perCallModel` grants, then
 * runs every `before_subagent_spawn` hook once and refuses a substitution — and
 * only then releases any item. Whatever fails after the policy reserved holds
 * settles them `refused-pre-spend` and releases the claimed rows, so a refused
 * batch never reaches a provider.
 */
import { logger } from "@oh-my-pi/pi-utils";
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
import { buildAgentOffers } from "./offers";
import {
	isManagedRoutingError,
	ManagedRoutingError,
	managedPolicyLimits,
	PolicyProtocolError,
	runReconciledPolicyOperation,
} from "./policy";
import type { ManagedRoot } from "./roots";
import {
	type HoldOutcome,
	type ManagedAuthorization,
	type ManagedExemptAuthorization,
	type ManagedOffer,
	type ManagedResultBlock,
	type ManagedRouteAuthorization,
	UNMANAGED_SPECIALIST_AGENTS,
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
	session: Pick<ToolSession, "systemJob">,
	policy: { agent: Pick<AgentDefinition, "name" | "source"> },
): ManagedExemptAuthorization["reason"] | undefined {
	if (session.systemJob) return "system-job";
	if (Object.hasOwn(UNMANAGED_SPECIALIST_AGENTS, policy.agent.name) && policy.agent.source !== "project") {
		return "specialist";
	}
	return undefined;
}

/** A trusted pin: a model the owner tagged (`^model:level` mention agent). Plan-row pins come from the policy. */
function ownerPin(
	session: ToolSession,
	policy: EffectiveSubagentPolicy,
): { pin: string; pinLevel?: string } | undefined {
	if (!(session.getSessionAgents?.() ?? []).includes(policy.agent)) return undefined;
	const selector = policy.agent.model?.[0];
	if (!selector) return undefined;
	const level = policy.agent.thinkingLevel;
	if (level && selector.endsWith(`:${level}`)) return { pin: selector.slice(0, -level.length - 1), pinLevel: level };
	return { pin: selector };
}

/** Settle hold ids with `outcome`; failures are logged (the policy expires orphaned holds). */
export async function settleHoldIds(root: ManagedRoot, holds: readonly string[], outcome: HoldOutcome): Promise<void> {
	if (holds.length === 0) return;
	let argv: readonly string[];
	try {
		argv = root.argv();
	} catch {
		return;
	}
	for (const hold of holds) await settleInOrder(hold, () => settleOne(argv, hold, outcome));
}

async function settleOne(argv: readonly string[], hold: string, outcome: HoldOutcome): Promise<void> {
	try {
		await runReconciledPolicyOperation(argv, { op: "settle", hold, outcome });
	} catch (error) {
		logger.warn("Managed routing: hold settlement failed", { hold, outcome, error: String(error) });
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
	settlementTails.set(hold, next);
	void next.then(() => {
		if (settlementTails.get(hold) === next) settlementTails.delete(hold);
	});
	return next;
}

/** Settle every hold of `authorization`. */
export async function settleHolds(
	root: ManagedRoot,
	authorization: ManagedAuthorization,
	outcome: HoldOutcome,
): Promise<void> {
	if (authorization.kind === "route") await settleHoldIds(root, authorization.holds, outcome);
}

/** A released item that will never run: its holds settle `refused-pre-spend` and its row claims go back. */
export async function discardPreparedSpawn(prepared: PreparedManagedSpawn): Promise<void> {
	// The journal decides whether this attempt is still the live one: a phase that already ended it owns its holds.
	const attempt = prepared.attempt;
	if (attempt) {
		const settled = prepared.root.journal.settle(attempt.id, { state: "failed", reason: "refused before it ran" });
		if (!settled.applied && settled.known) return;
	}
	prepared.releaseRows();
	await settleHolds(prepared.root, prepared.authorization, "refused-pre-spend");
}

/**
 * Settle a managed item once its run ended: judge the serving evidence, record the attempt in the
 * journal, give the rows of a failed or cancelled attempt back (only those are replaceable) and settle
 * the holds. Returns the result's `managed` block. A late settlement of an attempt the phase already
 * ended (or replaced) changes nothing, including its holds.
 */
export function finishManagedSpawn(
	prepared: PreparedManagedSpawn,
	outcome: {
		spendPossible: boolean;
		result?: SettledResult & Pick<SingleResult, "requests" | "usage">;
		failure?: string;
	},
): ManagedResultBlock | undefined {
	const { authorization, attempt, root } = prepared;
	if (authorization.kind !== "route") return undefined;
	const { result } = outcome;
	const verdict = result
		? judgeServing(authorization, result)
		: { state: "failed" as const, reason: outcome.failure ?? "the attempt ended without a result" };
	const state: ManagedResultBlock["state"] = verdict.state;
	if (attempt) {
		const settled = root.journal.settle(attempt.id, {
			state: verdict.state,
			served: result?.managedEvidence?.served ?? null,
			...(result?.managedEvidence ? { child: result.managedEvidence.sessionId } : {}),
			...(verdict.reason ? { reason: verdict.reason } : {}),
		});
		// An attempt this journal never recorded belongs to another session transcript: its holds still settle below.
		if (!settled.applied && settled.known) {
			return managedResultBlock(
				authorization,
				settled.state === "active" || settled.state === "unknown" ? "abandoned" : settled.state,
				result ?? { requests: 0, usage: undefined },
			);
		}
		if (verdict.state === "failed" || verdict.state === "cancelled") prepared.releaseRows();
	}
	if (!attempt && !outcome.spendPossible) prepared.releaseRows();
	void settleHolds(root, authorization, outcome.spendPossible ? "spent" : "refused-pre-spend");
	return managedResultBlock(authorization, state, result ?? { requests: 0, usage: undefined });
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
		void settleHolds(root, authorization, outcome);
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
	const argv = root.argv();
	let answer: Record<string, unknown>;
	try {
		answer = await runReconciledPolicyOperation(argv, payload, signal);
	} catch (error) {
		if (error instanceof PolicyProtocolError) {
			await settleHoldIds(root, holdIdsIn(error.answer), "refused-pre-spend");
		} else if (signal?.aborted) {
			void runReconciledPolicyOperation(argv, payload)
				.then(replayed => settleHoldIds(root, holdIdsIn(replayed), "refused-pre-spend"))
				.catch(replayError =>
					logger.warn("Managed routing: could not release an aborted dispatch", { error: String(replayError) }),
				);
		}
		throw error;
	}
	try {
		signal?.throwIfAborted();
		return authorizationsFromAnswer(answer, context);
	} catch (error) {
		await settleHoldIds(root, holdIdsIn(answer), "refused-pre-spend");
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
		...(item.pin ? { pin: item.pin, ownerPin: true } : {}),
		...(effort ? { effort } : {}),
	};
}

/** Why no route was offered for `agents`, and the one corrective action. */
function noOfferHint(agents: readonly string[]): string {
	return `No route is offered for ${agents.join(", ")} (no-grant): no signed-in chat model passes task.perCallModelAllow and the effort ceiling. Sign in to a subscription in Borg Settings › Accounts, or widen task.perCallModelAllow in ~/.omp/agent/config.yml.`;
}

/**
 * Run the barrier for `specs` and return every item prepared, or throw a {@link ManagedRoutingError}
 * (nothing released, every hold settled and every row claim undone).
 */
export async function prepareManagedSpawns(args: {
	root: ManagedRoot;
	session: ToolSession;
	call: string;
	specs: readonly ManagedSpawnSpec[];
	deps: ManagedPreparationDeps;
	signal?: AbortSignal;
}): Promise<PreparedManagedSpawn[]> {
	const { root, session, call, specs, deps, signal } = args;
	const cwd = session.cwd;
	const policies: EffectiveSubagentPolicy[] = [];
	for (const spec of specs) {
		if (spec.request.model !== undefined) {
			throw new ManagedRoutingError("A managed session does not accept a host-chosen subagent model.");
		}
		policies.push(spec.policy ?? (await deps.resolve(spec.request)));
	}
	const { binding, wire: bindingWire } = dispatchBinding(root, cwd);
	const authorizations: Array<ManagedAuthorization | undefined> = [];
	const routeIndexes: number[] = [];
	for (const [index, spec] of specs.entries()) {
		const policy = policies[index]!;
		const exemption = managedExemption(session, policy);
		if (exemption) {
			authorizations.push({ kind: "exempt", agent: policy.agent.name, reason: exemption });
			continue;
		}
		authorizations.push(undefined);
		// Managed-blocked: the host's reason refuses every ordinary delegation before anything else.
		if (root.blocked !== undefined) throw new ManagedRoutingError(`Managed routing is blocked: ${root.blocked}`);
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
		binding === undefined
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
	try {
		if (routeIndexes.length > 0) {
			const offersByAgent = new Map<string, ManagedOffer[]>();
			const items: DispatchItemContext[] = [];
			const overrides = cfgTaskAgentModelOverrides.get(session.settings);
			for (const index of routeIndexes) {
				const spec = specs[index]!;
				const policy = policies[index]!;
				let offers = offersByAgent.get(policy.agentName);
				if (!offers) {
					offers = await buildAgentOffers(session, policy);
					offersByAgent.set(policy.agentName, offers);
				}
				// Row work takes its model and effort from the bound rows, never from a pin.
				items.push({
					item: spec.item,
					agent: policy.agentName,
					offers,
					...(spec.rows?.length ? { rows: spec.rows } : ownerPin(session, policy)),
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
					offersByAgent.set(ROW_AGENT, await buildAgentOffers(session, rowPolicy));
				}
			}
			const rootId = session.getRootSessionId?.() ?? session.getSessionId?.() ?? "";
			const payload = {
				op: "dispatch",
				root: rootId,
				call,
				attempt: 1,
				sessionHarness: "omp",
				binding: bindingWire,
				items: items.map((item, position) => {
					const wire = wireItem(item, specs[routeIndexes[position]!]!.request);
					const replaces = binding && item.rows ? root.journal.replaceableHolds(binding, item.rows) : [];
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
				decided = await dispatchDecisions(root, payload, { root: rootId, cwd, call, attempt: 1, items }, signal);
			} catch (error) {
				const unoffered = [...offersByAgent].filter(([, offers]) => offers.length === 0).map(([agent]) => agent);
				if (error instanceof ManagedRoutingError && unoffered.length > 0) {
					throw new ManagedRoutingError(`${error.message}\n${noOfferHint(unoffered)}`, { cause: error });
				}
				throw error;
			}
			for (const [position, index] of routeIndexes.entries()) authorizations[index] = decided[position];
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
				for (const index of routeIndexes) {
					const authorization = authorizations[index];
					const rows = specs[index]!.rows;
					if (authorization?.kind !== "route" || !rows?.length) continue;
					const attempt = root.journal.beginAttempt({
						binding,
						rows,
						call,
						item: specs[index]!.item,
						authorization,
					});
					attempts[index] = attempt;
					// The send gate reads the attempt's journal state through this id.
					authorizations[index] = { ...authorization, journalAttempt: attempt.id };
				}
			}
		}
		return await releaseSpawns({
			root,
			specs,
			policies,
			authorizations: authorizations.map(authorization => authorization!),
			attempts,
			rowRelease,
			deps,
		});
	} catch (error) {
		releaseAllRows();
		// A refused batch never ran: its attempts end failed (replaceable), not active forever.
		for (const attempt of attempts) {
			if (attempt)
				root.journal.settle(attempt.id, { state: "failed", reason: "the batch was refused before any spend" });
		}
		await Promise.all(
			authorizations.map(authorization =>
				authorization ? settleHolds(root, authorization, "refused-pre-spend") : undefined,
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
	specs: readonly ManagedSpawnSpec[];
	policies: EffectiveSubagentPolicy[];
	authorizations: ManagedAuthorization[];
	attempts: ReadonlyArray<ManagedAttempt | undefined>;
	rowRelease: (index: number) => () => void;
	deps: ManagedPreparationDeps;
}): Promise<PreparedManagedSpawn[]> {
	const { root, specs, policies, authorizations, attempts, rowRelease, deps } = args;
	const resolved: Array<{ request: StructuredSubagentRequest; policy: EffectiveSubagentPolicy; selector?: string }> =
		[];
	for (const [index, spec] of specs.entries()) {
		const authorization = authorizations[index]!;
		if (authorization.kind === "exempt") {
			resolved.push({ request: spec.request, policy: policies[index]! });
			continue;
		}
		const selector = authorizedSelector(authorization);
		const callerModel = spec.request.perCallModel?.trim();
		if (callerModel !== undefined && callerModel !== selector && callerModel !== authorization.route) {
			throw new ManagedRoutingError(
				`Task item ${spec.item} asked for model ${JSON.stringify(callerModel)}, but the routing policy assigned ${selector}. In a managed session omit \`model\`; the policy chooses it.`,
			);
		}
		const request: StructuredSubagentRequest = {
			...spec.request,
			perCallModel: selector,
			effort: undefined,
			managedSelector: true,
		};
		resolved.push({ request, policy: await deps.resolve(request), selector });
	}
	const prepared: PreparedManagedSpawn[] = [];
	for (const [index, { request, policy, selector }] of resolved.entries()) {
		const authorization = authorizations[index]!;
		prepared.push({
			authorization,
			...(selector ? { selector } : {}),
			policy: await deps.runHook(request, policy, authorization.kind === "route"),
			root,
			releaseRows: rowRelease(index),
			...(attempts[index] ? { attempt: attempts[index] } : {}),
		});
	}
	return prepared;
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
	if (root.blocked !== undefined) throw new ManagedRoutingError(`Managed routing is blocked: ${root.blocked}`);
	const prior = root.children.get(childId);
	if (!prior) {
		throw new ManagedRoutingError(
			`Managed routing has no authorization on record for subagent ${childId}; start a fresh task.`,
		);
	}
	const policy = await deps.resolve({ session, invocationKind: "eval", assignment: "", agent: prior.agent });
	const offer = (await buildAgentOffers(session, policy)).find(
		candidate =>
			candidate.route === prior.route &&
			candidate.pool === prior.pool &&
			(prior.level === undefined ? candidate.levels.length === 0 : candidate.levels.includes(prior.level)),
	);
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
	const [authorization] = await dispatchDecisions(
		root,
		{
			op: "dispatch",
			root: rootId,
			call,
			attempt: 1,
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
	root.children.set(childId, authorization!);
	return authorization!;
}
