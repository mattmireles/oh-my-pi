/**
 * Serving evidence (Plan 079 Phase 4 §1). An attempt counts as served only when BOTH hold in that
 * attempt: a successful typed `SingleResult` settlement, and a primary turn that settled with output
 * (`turn-recovery`'s `onAssistantSettledSuccessfully`, read through the session's `primaryServed`) on
 * exactly the authorized route and level with no fallback. A startup selector, an earlier turn, an
 * advisor or a model's own claim is never evidence. Anything else that succeeded is `unverified`
 * and covers no row.
 */
import { escapeHarnessTags } from "../../session/harness-tags";
import type { SingleResult } from "../task-details";
import { isFireworksUltraFastKeyOnly, isFlatRateKeyOnly } from "./offers";
import type {
	ManagedLegacyCoverage,
	ManagedResultBlock,
	ManagedRouteAuthorization,
	ManagedServedEvidence,
	ServedRoute,
	SettlementState,
} from "./types";

/** The fields of a settled result that decide an attempt's fate. */
export type SettledResult = Pick<SingleResult, "exitCode" | "aborted" | "error"> & {
	output?: string;
	managedEvidence?: ManagedServedEvidence;
	unconfirmed?: true;
	unverified?: true;
};

/** Exact port of BorgMac's `AgyQuotaNotice` / CLI `isAgyQuotaNotice`. */
const AGY_QUOTA_NOTICE_MAX_CHARS = 400;
const AGY_QUOTA_NOTICE_PATTERN = /quota (?:reached|exceeded)|upgrade your subscription|resets in \d+\s*[dhm]/i;

/** True when `text` is Antigravity's short in-band quota notice rather than a real answer. */
export function isAntigravityQuotaNotice(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.length <= AGY_QUOTA_NOTICE_MAX_CHARS && AGY_QUOTA_NOTICE_PATTERN.test(trimmed);
}

/**
 * Whether a host task receipt's pool evidence matches its grant. A scheduled subscription must have
 * served. A key-only route (the flat-rate gateway or the pinned Fireworks Ultra-fast route) must show
 * no stored login at all (`pool` absent; `null` is a login whose pool is unknown) on exactly the
 * authorized route and level with no fallback.
 */
export function servedPoolProven(authorized: ManagedRouteAuthorization, served: ServedRoute): boolean {
	const grant = servingGrant(authorized);
	if (!grant) return false;
	if (grant.pool) return served.pool === grant.pool;
	return (
		(isFlatRateKeyOnly(grant) || isFireworksUltraFastKeyOnly(grant)) &&
		served.pool === undefined &&
		served.route === grant.route &&
		served.level === grant.level &&
		served.isFallback === false
	);
}

/**
 * The authorization as the Mac that served it proves it. A remote child runs on the target's login, so
 * its evidence is judged against the pool the target admitted; without that admission nothing proves it.
 */
function servingGrant(grant: ManagedRouteAuthorization): ManagedRouteAuthorization | undefined {
	if (!grant.remote) return grant;
	if (grant.remote.pool === undefined) return undefined;
	return { ...grant, pool: grant.remote.pool, credentials: undefined };
}

export interface ServingVerdict {
	state: Extract<SettlementState, "verified" | "unverified" | "failed" | "cancelled">;
	reason?: string;
}

/** Whether `served` is exactly what `authorization` allows: route, level, pool and attestation. */
function servedAsAuthorized(
	authorized: ManagedRouteAuthorization,
	served: ServedRoute,
	result: SettledResult,
): string | undefined {
	const authorization = servingGrant(authorized);
	if (!authorization) return "the other Mac never proved an offer for this route";
	if (served.route !== authorization.route) {
		return `it was served on ${served.route}, not the authorized ${authorization.route}`;
	}
	if (served.level !== authorization.level) {
		return `it was served at level ${served.level ?? "none"}, not the authorized ${authorization.level ?? "none"}`;
	}
	// The journal credits rows before the host receives its RPC receipt.
	if (
		(isFlatRateKeyOnly(authorization) || isFireworksUltraFastKeyOnly(authorization)) &&
		!servedPoolProven(authorization, served)
	) {
		return "the key-only turn did not prove direct service without a stored login";
	}
	// A scheduled subscription must be the one that served it; the reason never names a pool key.
	if (authorization.pool !== null && served.pool !== authorization.pool) {
		return served.pool === undefined
			? "nothing proves which subscription served it"
			: "it was served from a different subscription than the one scheduled";
	}
	if ((authorization.harness ?? "omp") === "antigravity") {
		if (!authorization.route.startsWith("acp:antigravity/")) {
			return `native Antigravity harness cannot authorize ${authorization.route}`;
		}
		if (typeof served.level !== "string" || !served.level.trim()) {
			return "native Antigravity turn lacks an explicit served effort level";
		}
		if (served.attestation !== "runtime-readback") {
			return "native Antigravity turn lacks runtime-readback attestation";
		}
		if (served.isFallback === true) return `it was served by fallback routing on ${served.route}`;
		if (served.rawStopReason !== "end_turn") {
			return `native Antigravity turn ended with stopReason ${served.rawStopReason ?? "none"}, not end_turn`;
		}
		const sessionId = result.managedEvidence?.sessionId;
		if (!sessionId || sessionId === authorization.root) {
			return "native Antigravity turn lacks a distinct adapter-confirmed session id";
		}
		if (typeof result.output !== "string" || !result.output.trim()) {
			return "native Antigravity turn produced empty or missing output";
		}
		if (isAntigravityQuotaNotice(result.output)) {
			return "native Antigravity turn returned a quota notice";
		}
		return undefined;
	}
	if (served.attestation !== undefined && served.attestation !== "native-stream") {
		return `OMP stream cannot settle under ${served.attestation} attestation`;
	}
	if (served.isFallback) return `it was served by fallback routing on ${served.route}`;
	if (served.isFallback !== false) return `no direct serving proof for ${served.route}`;
	return undefined;
}

/** Judge one settled attempt against its authorization. */
export function judgeServing(authorization: ManagedRouteAuthorization, result: SettledResult): ServingVerdict {
	// Never `cancelled` or `failed`: those free the attempt, and this child may still be running.
	if (result.unconfirmed)
		return { state: "unverified", reason: result.error ?? "the remote child's end is unconfirmed" };
	if (result.unverified)
		return { state: "unverified", reason: result.error ?? "nothing proves what served the remote child" };
	if (result.aborted) return { state: "cancelled", reason: "the attempt was cancelled" };
	if (result.exitCode !== 0 || result.error !== undefined) {
		return { state: "failed", reason: result.error ?? `the attempt exited with status ${result.exitCode}` };
	}
	const served = result.managedEvidence?.served;
	if (!served) {
		return {
			state: "unverified",
			reason: "no primary turn of this attempt produced output, so nothing proves what served it",
		};
	}
	const mismatch = servedAsAuthorized(authorization, served, result);
	return mismatch ? { state: "unverified", reason: mismatch } : { state: "verified" };
}

/** The `managed` block of a task result: what the policy chose, what served, how the attempt ended. */
export function managedResultBlock(
	authorization: ManagedRouteAuthorization,
	state: SettlementState,
	result: Pick<SingleResult, "managedEvidence" | "requests" | "usage">,
	spendPossible?: boolean,
): ManagedResultBlock {
	const served = result.managedEvidence?.served;
	const configuredRoute = result.managedEvidence?.configuredRoute;
	const usage = result.usage;
	return {
		...authorization.decision,
		chosen: { route: authorization.route, ...(authorization.level ? { level: authorization.level } : {}) },
		served: served ? { route: served.route, ...(served.level ? { level: served.level } : {}) } : null,
		usage:
			result.requests > 0 && usage
				? {
						requests: result.requests,
						input: usage.input,
						output: usage.output,
						cacheRead: usage.cacheRead,
						cacheWrite: usage.cacheWrite,
					}
				: "unknown",
		...(spendPossible !== undefined ? { spendPossible } : {}),
		...(configuredRoute ? { configuredRoute } : {}),
		state,
	};
}

/** The `managed` block as a coordinator reads it in a task result: plain strings, nothing the policy supplied unescaped. */
export interface ManagedBlockView {
	state: string;
	class?: string;
	tier?: string;
	reason?: string;
	chosen: string;
	served: string;
	usage: string;
}

const routeAndLevel = (route: { route: string; level?: string }): string =>
	route.level ? `${route.route}:${route.level}` : route.route;

/** Render `block` for the coordinator-visible task result text. */
export function managedBlockView(block: ManagedResultBlock): ManagedBlockView {
	const { usage } = block;
	return {
		state: block.state,
		...(block.class ? { class: escapeHarnessTags(block.class) } : {}),
		...(block.tier ? { tier: escapeHarnessTags(block.tier) } : {}),
		...(block.reason ? { reason: escapeHarnessTags(block.reason) } : {}),
		chosen: routeAndLevel(block.chosen),
		served: block.served ? routeAndLevel(block.served) : "none",
		usage:
			usage === "unknown"
				? "unknown"
				: `${usage.requests} request${usage.requests === 1 ? "" : "s"}, ${usage.input} in, ${usage.output} out, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write`,
	};
}

/**
 * The `Model-Route` trailer for one served route and level, in the execute-plan run-record format
 * (`Model-Route: <slug> effort=<effort>`): the slug is the model id without provider or `@upstream`,
 * the effort the policy's vocabulary (`xhigh` runs as `max`). The journal keeps the full provider route.
 */
export function routeTrailer(served: Pick<ServedRoute, "route" | "level">): string {
	const identity = served.route.slice(served.route.indexOf("/") + 1);
	const slug = identity.split("@", 1)[0]!;
	const level = served.level;
	const effort = level === undefined ? "none" : level === "xhigh" ? "max" : level === "minimal" ? "low" : level;
	return `Model-Route: ${slug} effort=${effort}`;
}

/**
 * The `Legacy-Route` trailer for one pre-`borg.37` reconciled row. It is
 * deliberately not a `Model-Route`: the route comes from the old engine's
 * structured job result, not a native verified settlement. The evidence digest
 * names the exact legacy records the operator reconciled.
 */
export function legacyRouteTrailer(legacy: Pick<ManagedLegacyCoverage, "route" | "level" | "evidence">): string {
	const identity = legacy.route.slice(legacy.route.indexOf("/") + 1);
	const slug = identity.split("@", 1)[0]!;
	const level = legacy.level;
	const effort = level === undefined ? "none" : level === "xhigh" ? "max" : level === "minimal" ? "low" : level;
	return `Legacy-Route: ${slug} effort=${effort} evidence=${legacy.evidence}`;
}
