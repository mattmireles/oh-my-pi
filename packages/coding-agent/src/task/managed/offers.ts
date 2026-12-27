/**
 * Offers: the routes a managed agent may run on, built inside the engine. A
 * route is offered only when it is an available chat model the live per-call
 * grants approve for that agent (operator roles and allowlists, provider
 * admission), with the exact thinking levels the engine sends for it under the
 * effective `task.maxEffort` ceiling (an unsupported level is not offered, never
 * clamped), once per subscription pool of the credentials it would use.
 */
import type { RpcHostExecOffer } from "../../modes/rpc/host-exec";
import { STANDARD_EFFORTS, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import {
	FIREWORKS_ULTRAFAST_MODEL_ID,
	FIREWORKS_ULTRAFAST_PROVIDER,
	fireworksUltraFastModel,
} from "@oh-my-pi/pi-catalog/fireworks-ultrafast";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import type { Api, Model, UsageCredentialPool } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { isAmbientKeyLockEnv } from "@oh-my-pi/pi-utils/env";
import { cfgDisabledProviders } from "../../config/model-settings";
import { formatModelStringWithRouting, getModelMatchPreferences } from "../../config/model-resolver";
import { effortCeilingFor } from "../../thinking/levels";
import type { ToolSession } from "../../tools";
import { assertPerCallModelApproved, parentModelGrantPattern, type PerCallModelGrants } from "../model-approval";
import { isReadOnlyAgent } from "../read-only-policy";
import { taskEffortCeiling } from "../settings";
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from "../structured-subagent";
import {
	ACP_CHILD_APIS,
	type ManagedCredentials,
	type ManagedOffer,
	type ManagedRouteAuthorization,
	SPECIALIST_AGENTS,
} from "./types";
import { managedRootFor } from "./roots";

/** Built-in/shared review roles that are immune to chat model pins and taskClass overrides. */
export const REVIEW_ROLES: ReadonlySet<string> = new Set([
	"reviewer",
	"security-reviewer",
	"frontier-reviewer",
	"second-opinion-reviewer",
	"second-opinion-lite-reviewer",
	"second-opinion-hardcore-reviewer",
	"phase-review-first",
	"phase-review-second",
	"intent-reviewer",
]);

/** Built-in/shared read-only review & research roles eligible for native Antigravity offers in Phase 2. */
export const NATIVE_AGY_READ_ONLY_ROLES: ReadonlySet<string> = new Set([...REVIEW_ROLES, "scout"]);

/**
 * True when `policy` represents a read-only role eligible for native Antigravity execution in Phase 2.
 * Excludes vision specialists (`SPECIALIST_AGENTS`), restricted custom tool allowlists, custom tools,
 * and non-bundled overrides whose effective tool list is not strictly read-only.
 */
export function isNativeAgyReadOnlyCandidate(
	policy: EffectiveSubagentPolicy,
	request?: { restrictToolNames?: boolean; customTools?: readonly unknown[] },
): boolean {
	if (Object.hasOwn(SPECIALIST_AGENTS, policy.agentName)) return false;
	if (request?.restrictToolNames === true) return false;
	if ((request?.customTools?.length ?? 0) > 0) return false;
	if (NATIVE_AGY_READ_ONLY_ROLES.has(policy.agentName) && policy.agent.source === "bundled") {
		return true;
	}
	return isReadOnlyAgent(policy.effectiveAgent);
}

/** Filters host-supplied Antigravity offer levels against `task.maxEffort` (never clamping). */
function offeredHostLevels(
	rawLevels: readonly string[],
	route: string,
	session: Pick<ToolSession, "settings">,
): string[] {
	const rawCeiling = taskEffortCeiling(session.settings);
	const modelId = route.slice("acp:antigravity/".length);
	const ceiling =
		typeof rawCeiling === "function"
			? rawCeiling({ provider: "acp:antigravity", id: modelId } as Model<Api>)
			: rawCeiling;
	const maxIndex = ceiling === undefined ? STANDARD_EFFORTS.length - 1 : THINKING_EFFORTS.indexOf(ceiling);
	return rawLevels.filter(level => {
		const idx = STANDARD_EFFORTS.indexOf(level as (typeof STANDARD_EFFORTS)[number]);
		if (idx === -1) return false;
		return maxIndex < 0 ? true : idx <= maxIndex;
	});
}

/**
 * Execution mode allowed for native Antigravity offers on `policy`:
 * - `"read-only"`: built-in/shared review & research roles or read-only custom agents.
 * - `"read-write"`: unrestricted coding roles (`task`, `sonic`, plan rows, custom agents without a tool allowlist).
 * - `null`: vision specialists, restricted tool-allowlist workers, `restrictToolNames`, or `customTools`.
 */
export function nativeAgyModeForCandidate(
	policy: EffectiveSubagentPolicy,
	request?: { restrictToolNames?: boolean; customTools?: readonly unknown[] },
): "read-only" | "read-write" | null {
	if (Object.hasOwn(SPECIALIST_AGENTS, policy.agentName)) return null;
	if (request?.restrictToolNames === true) return null;
	if ((request?.customTools?.length ?? 0) > 0) return null;
	if (isNativeAgyReadOnlyCandidate(policy, request)) return "read-only";
	if (NATIVE_AGY_READ_ONLY_ROLES.has(policy.agentName)) return null;
	if (policy.effectiveAgent.tools === undefined) {
		return "read-write";
	}
	return null;
}

/** Converts host-pulled Antigravity offers into policy-ready `ManagedOffer`s for eligible roles. */
export function filterHostOffersForAgent(
	hostOffers: readonly RpcHostExecOffer[],
	session: ToolSession,
	policy: EffectiveSubagentPolicy,
	request?: { restrictToolNames?: boolean; customTools?: readonly unknown[] },
): ManagedOffer[] {
	if (!hostOffers.length || nativeAgyModeForCandidate(policy, request) === null) return [];
	const out: ManagedOffer[] = [];
	const seen = new Set<string>();
	for (const offer of hostOffers) {
		if (offer.harness !== "antigravity" || !offer.route.startsWith("acp:antigravity/")) continue;
		const levels = offeredHostLevels(offer.levels, offer.route, session);
		if (levels.length === 0) continue;
		const pool = offer.pool ?? null;
		const dedupe = `${offer.route}\0${pool ?? ""}`;
		if (seen.has(dedupe)) continue;
		seen.add(dedupe);
		out.push({
			offer: crypto.randomUUID(),
			harness: "antigravity",
			route: offer.route,
			displayName: offer.displayName,
			levels,
			pool,
		});
	}
	return out;
}

/** Specialist offers and send-time checks require a transport that actually forwards screenshots. */
export function supportsManagedRole(agent: string, model: Model<Api>): boolean {
	return !Object.hasOwn(SPECIALIST_AGENTS, agent) || (sendsImageInputOnWire(model) && model.supportsTools !== false);
}

/** The grants a per-call selector for `policy`'s agent is checked against; the same inputs preflight uses. */
export function managedGrantsFor(session: ToolSession, policy: EffectiveSubagentPolicy): PerCallModelGrants {
	const parent = session.getActiveModel?.();
	return {
		settings: session.settings,
		agentName: policy.agent.name,
		agentModel: policy.agent.model,
		agentSource: policy.agent.source,
		parentModelPattern: parent ? parentModelGrantPattern(parent) : session.getActiveModelString?.(),
		matchPreferences: structuredClone(getModelMatchPreferences(session.settings.grantAuthority())),
		// Managed: every available chat model is offerable; the host policy grants by the owner's ranking.
		managed: true,
	};
}

/** Exact levels the engine sends `model` at, at or below the live effort ceiling. */
export function offeredLevels(model: Model<Api>, session: Pick<ToolSession, "settings">): string[] {
	const ceiling = effortCeilingFor(taskEffortCeiling(session.settings), model);
	const maxIndex = ceiling === undefined ? STANDARD_EFFORTS.length - 1 : THINKING_EFFORTS.indexOf(ceiling);
	// Persistent mode is never a per-spawn level, so only standard depths are offered.
	return getSupportedEfforts(model).filter(effort => {
		const index = THINKING_EFFORTS.indexOf(effort);
		return index < STANDARD_EFFORTS.length && index <= maxIndex;
	});
}

/**
 * Gateway whose own key buys a flat-rate plan (no subscription pool exists to prove). The paired
 * routing policy accepts a pool-less host task for exactly this shape.
 */
const FLAT_RATE_KEY_ROUTE = /^lunaroute\/[a-zA-Z0-9][\w.:-]*$/;

/**
 * An OMP route on the flat-rate gateway reached by its API key alone: no stored login, so no pool.
 * An unproven login (`pool: null` with `credentials`) and every other key-billed provider are not this.
 */
export function isFlatRateKeyOnly(
	offer: Pick<ManagedRouteAuthorization, "harness" | "route" | "pool" | "credentials">,
): boolean {
	return offer.harness === "omp" && FLAT_RATE_KEY_ROUTE.test(offer.route) && offer.pool === null && !offer.credentials;
}

const FIREWORKS_ULTRAFAST_ROUTE = `${FIREWORKS_ULTRAFAST_PROVIDER}/${FIREWORKS_ULTRAFAST_MODEL_ID}`;

/**
 * The owner-ranked pinned Fireworks Ultra-fast route reached by its single stored login key alone: no
 * subscription pool exists to prove, so the paired routing policy accepts it as a pool-less host task.
 */
export function isFireworksUltraFastKeyOnly(
	offer: Pick<ManagedRouteAuthorization, "harness" | "route" | "pool" | "credentials">,
): boolean {
	return (
		offer.harness === "omp" && offer.route === FIREWORKS_ULTRAFAST_ROUTE && offer.pool === null && !offer.credentials
	);
}

/**
 * Whether a host execution task may be dispatched to `offer`: native Antigravity on a proven pool, an
 * OMP subscription bound to its login on a proven pool, the key-only flat-rate gateway, or the
 * owner-ranked key-only Fireworks Ultra-fast route.
 */
export function isHostTaskOffer(offer: ManagedOffer): boolean {
	if (offer.pool) return offer.harness === "antigravity" || offer.credentials !== undefined;
	return isFlatRateKeyOnly(offer) || isFireworksUltraFastKeyOnly(offer);
}

/**
 * Credential groups of `provider`: one per proven pool, none for a key-only provider, and for the
 * logins whose pool is unproven exactly one offer bound to the single login selection would take
 * first (the first unblocked one in storage order, as an unkeyed pick scans): never several unproven
 * logins behind one offer, which would let the child rotate across subscriptions nobody scheduled.
 */
function credentialGroups(
	provider: string,
	logins: readonly UsageCredentialPool[],
	accountPool: readonly string[] | undefined,
	excludeBlocked: boolean,
): Array<{ pool: string | null; credentials?: ManagedCredentials }> {
	if (logins.length === 0) return accountPool ? [] : [{ pool: null }];
	const proven = new Map<string, string[]>();
	let unproven: UsageCredentialPool | undefined;
	for (const login of logins) {
		if (excludeBlocked && login.blocked) continue;
		if (login.identityKey === null) continue;
		if (accountPool && !accountPool.includes(login.identityKey)) continue;
		if (login.pool === undefined) {
			if (!unproven || (unproven.blocked && !login.blocked)) unproven = login;
			continue;
		}
		const keys = proven.get(login.pool);
		if (keys) keys.push(login.identityKey);
		else proven.set(login.pool, [login.identityKey]);
	}
	const groups: Array<{ pool: string | null; credentials?: ManagedCredentials }> = [...proven].map(
		([pool, identityKeys]) => ({ pool, credentials: { provider, identityKeys } }),
	);
	if (unproven?.identityKey) {
		groups.push({ pool: null, credentials: { provider, identityKeys: [unproven.identityKey] } });
	}
	return groups;
}

/**
 * Every route `policy`'s agent may be dispatched to now. Empty when nothing qualifies; the policy
 * then refuses with its own corrective action.
 */
export async function buildAgentOffers(
	session: ToolSession,
	policy: EffectiveSubagentPolicy,
	paired = managedRootFor(session)?.protocol === 2,
	/** The child receives original images, which only a model that takes them on the wire can read. */
	images = false,
): Promise<ManagedOffer[]> {
	const registry = session.modelRegistry;
	if (!registry) return [];
	let available = registry.getAvailable("all");
	if (available.length === 0 && registry.isBackgroundRefreshPending()) {
		await registry.awaitBackgroundRefresh();
		available = registry.getAvailable("all");
	}
	if (isAmbientKeyLockEnv() && !cfgDisabledProviders.get(session.settings).includes("fireworks")) {
		const auth = registry.authStorage;
		const rows = auth.credentials.list("fireworks").filter(row => row.disabledCause === null);
		const row = rows.length === 1 ? rows[0] : undefined;
		if (
			row?.credential.type === "api_key" &&
			row.credential.source === "login" &&
			Boolean(row.credential.key) &&
			auth.keys.source("fireworks")?.kind === "api_key"
		) {
			available = [...available, fireworksUltraFastModel()];
		}
	}
	const grants = managedGrantsFor(session, policy);
	const loginsByProvider = new Map<string, UsageCredentialPool[]>();
	const offers: ManagedOffer[] = [];
	const seen = new Set<string>();
	for (const model of available) {
		// An unknown dialect may use its declared ladder. A provisional ladder would require probing.
		if (images && !sendsImageInputOnWire(model)) continue;
		if (paired && (model.thinking?.unverified || !supportsManagedRole(policy.agentName, model))) continue;
		if (modelKind(model) !== "chat" || Object.hasOwn(ACP_CHILD_APIS, model.api)) continue;
		try {
			assertPerCallModelApproved(model, grants, registry);
		} catch {
			continue;
		}
		const route = formatModelStringWithRouting(model);
		if (route.startsWith("acp:")) continue;
		let logins = paired ? undefined : loginsByProvider.get(model.provider);
		if (!logins) {
			logins = registry.authStorage.usage.credentialPools(model.provider, paired ? model.id : undefined);
			if (!paired) loginsByProvider.set(model.provider, logins);
		}
		const levels = offeredLevels(model, session);
		// A reasoning model with nothing at or below the ceiling has no level the engine may send.
		if (levels.length === 0 && getSupportedEfforts(model).length > 0) continue;
		for (const group of credentialGroups(
			model.provider,
			logins,
			policy.oauthAccountPools?.[model.provider],
			paired,
		)) {
			const dedupe = `${route}\0${group.pool ?? ""}`;
			if (seen.has(dedupe)) continue;
			seen.add(dedupe);
			offers.push({
				offer: crypto.randomUUID(),
				harness: "omp",
				route,
				displayName: model.name,
				levels,
				pool: group.pool,
				...(group.credentials ? { credentials: group.credentials } : {}),
			});
		}
	}
	return offers;
}
