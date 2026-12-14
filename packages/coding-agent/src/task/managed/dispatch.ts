/**
 * The managed batch barrier. For one call (a task batch, an eval `agent()`, a
 * workpool's first turn) it validates rows, builds offers, sends exactly one
 * `dispatch`, resolves every decision through the `perCallModel` grants, runs
 * every `before_subagent_spawn` hook once and refuses a substitution — and only
 * then releases any item. Whatever fails after the policy reserved holds
 * settles them `refused-pre-spend` and releases the claimed rows, so a refused
 * batch never reaches a provider.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../../tools";
import { cfgTaskAgentModelOverrides, perCallModelEnabled } from "../settings";
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from "../structured-subagent";
import { authorizationsFromAnswer, authorizedSelector, type DispatchItemContext } from "./authorization";
import { buildAgentOffers } from "./offers";
import { ManagedRoutingError, runReconciledPolicyOperation } from "./policy";
import { claimRows, type ManagedRoot, unclaimedRows } from "./roots";
import {
	type HoldOutcome,
	type ManagedAuthorization,
	type ManagedOffer,
	type ManagedRouteAuthorization,
	UNMANAGED_SPECIALIST_AGENTS,
} from "./types";

/** The only agent whose items may claim plan rows; reviews, scouts and nested work keep their ordinary tier. */
const ROW_AGENT = "task";

/** Coarse caller effort → the level the policy reads as the request's effort (it picks the exact level). */
const CALLER_EFFORT: Readonly<Record<string, string>> = { lo: "low", med: "medium", hi: "high" };

/** How often a running child's holds are renewed (`live`), inside the policy's two-refresh orphan window. */
const LIVE_RENEWAL_MS = 4 * 60_000;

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

function isSpecialist(policy: EffectiveSubagentPolicy): boolean {
	return Object.hasOwn(UNMANAGED_SPECIALIST_AGENTS, policy.agent.name) && policy.agent.source !== "project";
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

/** Settle every hold of `authorization`; failures are logged (the policy expires orphaned holds). */
export async function settleHolds(
	root: Pick<ManagedRoot, "policy">,
	authorization: ManagedAuthorization,
	outcome: HoldOutcome,
): Promise<void> {
	if (authorization.kind !== "route") return;
	for (const hold of authorization.holds) {
		try {
			await runReconciledPolicyOperation(root.policy, { op: "settle", hold, outcome });
		} catch (error) {
			logger.warn("Managed routing: hold settlement failed", { hold, outcome, error: String(error) });
		}
	}
}

/** Renew `authorization`'s holds while its child runs; returns the stop. */
export function renewHoldsWhileLive(
	root: Pick<ManagedRoot, "policy">,
	authorization: ManagedAuthorization,
): () => void {
	if (authorization.kind !== "route" || authorization.holds.length === 0) return () => {};
	const timer = setInterval(() => void settleHolds(root, authorization, "live"), LIVE_RENEWAL_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}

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
			unclaimedRows: unclaimedRows(binding),
		},
	};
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
	return undefined;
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
	const routeIndexes: number[] = [];
	for (const [index, spec] of specs.entries()) {
		const policy = policies[index]!;
		const problem = rowProblem(root, session, spec, policy, binding !== undefined);
		if (problem) throw new ManagedRoutingError(problem);
		if (isSpecialist(policy)) continue;
		if (!perCallModelEnabled(session.settings, spec.request.invocationKind)) {
			throw new ManagedRoutingError(
				`Managed routing needs per-call model selection, but task.perCallModel does not allow ${spec.request.invocationKind} calls. Ask the owner to enable it.`,
			);
		}
		routeIndexes.push(index);
	}
	const releaseRows =
		binding === undefined
			? () => {}
			: claimRows(
					binding,
					routeIndexes.map(index => specs[index]!.rows ?? []),
				);
	if (typeof releaseRows === "string") throw new ManagedRoutingError(`Row claim refused: ${releaseRows}.`);

	const authorizations: Array<ManagedAuthorization | undefined> = specs.map((_spec, index) =>
		routeIndexes.includes(index) ? undefined : { kind: "specialist", agent: policies[index]!.agent.name },
	);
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
				items.push({
					item: spec.item,
					agent: policy.agentName,
					offers,
					...ownerPin(session, policy),
					...(spec.rows?.length ? { rows: spec.rows } : {}),
				});
			}
			const rootId = session.getRootSessionId?.() ?? session.getSessionId?.() ?? "";
			const answer = await runReconciledPolicyOperation(
				root.policy,
				{
					op: "dispatch",
					root: rootId,
					call,
					attempt: 1,
					sessionHarness: "omp",
					binding: bindingWire,
					items: items.map((item, position) => {
						const request = specs[routeIndexes[position]!]!.request;
						const effort =
							item.pinLevel ?? (request.effort !== undefined ? CALLER_EFFORT[request.effort] : undefined);
						return {
							item: item.item,
							agent: item.agent,
							...(item.rows ? { rows: item.rows } : {}),
							...(item.pin ? { pin: item.pin } : {}),
							...(effort ? { effort } : {}),
						};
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
				},
				signal,
			);
			const decided = authorizationsFromAnswer(answer, { root: rootId, cwd, call, attempt: 1, items });
			for (const [position, index] of routeIndexes.entries()) authorizations[index] = decided[position];
		}
		return await releaseSpawns({ root, specs, policies, authorizations, deps });
	} catch (error) {
		releaseRows();
		await Promise.all(
			authorizations.map(authorization =>
				authorization ? settleHolds(root, authorization, "refused-pre-spend") : undefined,
			),
		);
		throw error;
	}
}

/** Resolve each decision through the per-call grants and run each spawn hook once; any refusal throws. */
async function releaseSpawns(args: {
	root: ManagedRoot;
	specs: readonly ManagedSpawnSpec[];
	policies: EffectiveSubagentPolicy[];
	authorizations: Array<ManagedAuthorization | undefined>;
	deps: ManagedPreparationDeps;
}): Promise<PreparedManagedSpawn[]> {
	const { root, specs, policies, authorizations, deps } = args;
	const prepared: PreparedManagedSpawn[] = [];
	for (const [index, spec] of specs.entries()) {
		const authorization = authorizations[index]!;
		if (authorization.kind === "specialist") {
			prepared.push({ authorization, policy: await deps.runHook(spec.request, policies[index]!, false), root });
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
		const policy = await deps.runHook(request, await deps.resolve(request), true);
		prepared.push({ authorization, selector, policy, root });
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
	const answer = await runReconciledPolicyOperation(
		root.policy,
		{
			op: "dispatch",
			root: rootId,
			call,
			attempt: 1,
			sessionHarness: "omp",
			binding: dispatchBinding(root, session.cwd).wire,
			items: [{ item, agent: prior.agent, ...(prior.level ? { effort: prior.level } : {}) }],
			agents: {
				[prior.agent]: {
					offers: [{ ...offer, credentials: undefined }],
					override: Object.hasOwn(overrides, prior.agent) ? overrides[prior.agent] : null,
				},
			},
		},
		signal,
	);
	const [authorization] = authorizationsFromAnswer(answer, {
		root: rootId,
		cwd: session.cwd,
		call,
		attempt: 1,
		items,
	});
	root.children.set(childId, authorization!);
	return authorization!;
}
