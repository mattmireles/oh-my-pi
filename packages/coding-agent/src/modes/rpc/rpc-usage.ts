/**
 * Subscription usage for an RPC host, built from the session's usage reports (the same ones the TUI's
 * status line reads):
 * - `providers`: per provider, for a model picker (Borg shows "62% left" beside each provider).
 * - `pools`: per subscription, for a scheduler choosing between subscriptions (Borg Plan 079). Projected
 *   from the reports before they are flattened by provider, keyed by an opaque installation-local pool
 *   key (`UsageApi.pools`); a report no verified login speaks for has no pool, so its quota is unknown.
 *   Which limits gate a pool, for which models, and the account's reserve come from the credential
 *   boundary's own strategies and policies (`UsagePoolBinding`), never from labels.
 */
import {
	RETRY_AFTER_WINDOW_ID,
	type UsageLimit,
	type UsagePoolBinding,
	type UsagePoolGate,
	type UsagePoolSample,
	type UsageReport,
	usageSubscriptionPlan,
} from "@oh-my-pi/pi-ai";
import { isUsageLimitExhausted, windowResetAt } from "@oh-my-pi/pi-ai/auth/usage-report";

export interface SubscriptionWindow {
	/** The limit's label ("5 Hour", "Weekly", "Opus weekly"). */
	label: string;
	/** Fraction of the window used, 0..1. */
	usedFraction: number;
	/** When the window resets, epoch ms. */
	resetsAt?: number;
}

export interface SubscriptionUsage {
	provider: string;
	/** The account's paid plan, when the provider names it ("Max 20x"). */
	plan?: string;
	windows: SubscriptionWindow[];
}

/**
 * `blocked`: a provider refusal holds the account until its stated reset. `exhausted`: the provider
 * said so, or the reported amounts are used up. A low remaining fraction is neither.
 */
export type SubscriptionLimitStatus = "ok" | "warning" | "exhausted" | "blocked" | "unknown";

/** One limit window of a subscription pool. Absent fields are unknown, never zero. */
export interface SubscriptionPoolLimit {
	/** The provider's limit id; `(pool, sharedGroup ?? "", id)` names one window. */
	id: string;
	label?: string;
	/** The model slugs the limit gates; absent, every model the pool serves. */
	modelIds?: string[];
	/** Routing-specific copies of one upstream quota share this; one `(sharedGroup, id)` counts once. */
	sharedGroup?: string;
	durationMs?: number;
	resetsAt?: number;
	/** `true`: `resetsAt` is only the next incremental regeneration step, not a full renewal. Never `false`. */
	incremental?: boolean;
	/** Fraction of the window used, 0..1. */
	usedFraction?: number;
	status?: SubscriptionLimitStatus;
	/** The provider states the limit has no cap. */
	uncapped?: boolean;
	/** Fraction (0..1) of the window credential selection keeps in reserve on this account; absent, none. */
	reserveFraction?: number;
	/** When the provider last measured this window, epoch ms (older than the report for a carried-over limit). */
	fetchedAt: number;
	/** Median recent hourly increase of `usedFraction` ({@link poolHistoryRate}). */
	historicalRate?: number;
	/** Intervals behind `historicalRate`. */
	rateIntervals?: number;
}

export interface SubscriptionPool {
	/** Opaque installation-local key; never an account id, email, selector or secret. */
	pool: string;
	provider: string;
	plan?: string;
	limits: SubscriptionPoolLimit[];
}

/** How far back `get_subscription_usage` reads history for {@link poolHistoryRate}. */
export const POOL_HISTORY_LOOKBACK_MS = 7 * 24 * 3_600_000;

const HOUR_MS = 3_600_000;
const MAX_RATE_GAP_MS = 2 * HOUR_MS;
const MAX_RATE_INTERVALS = 24;
const MIN_RATE_INTERVALS = 3;
/** A reset deadline that moves further than this between snapshots started a new window. */
const RESET_JITTER_MS = 60_000;

/** A limit's used fraction from whichever amounts the provider reported; undefined when none. */
export function usedFraction(limit: UsageLimit): number | undefined {
	const amount = limit.amount;
	let fraction = amount.usedFraction;
	if (fraction === undefined && amount.remainingFraction !== undefined) fraction = 1 - amount.remainingFraction;
	if (fraction === undefined && amount.used !== undefined && amount.limit) fraction = amount.used / amount.limit;
	if (fraction === undefined && amount.unit === "percent" && amount.used !== undefined) fraction = amount.used / 100;
	if (fraction === undefined || !Number.isFinite(fraction)) return undefined;
	return Math.min(Math.max(fraction, 0), 1);
}

/** One entry per provider that reported a quantitative window. */
export function subscriptionUsage(reports: readonly UsageReport[]): SubscriptionUsage[] {
	const byProvider = new Map<string, SubscriptionUsage>();
	for (const report of reports) {
		const windows: SubscriptionWindow[] = [];
		for (const limit of report.limits) {
			const fraction = usedFraction(limit);
			if (fraction === undefined) continue;
			const window: SubscriptionWindow = { label: limit.window?.label ?? limit.label, usedFraction: fraction };
			if (limit.window?.resetsAt !== undefined) window.resetsAt = limit.window.resetsAt;
			windows.push(window);
		}
		if (windows.length === 0) continue;
		const entry = byProvider.get(report.provider) ?? { provider: report.provider, windows: [] };
		const plan = report.metadata?.subscriptionPlan;
		if (typeof plan === "string" && plan.trim() && !entry.plan) entry.plan = plan.trim();
		entry.windows.push(...windows);
		byProvider.set(report.provider, entry);
	}
	return [...byProvider.values()];
}

/** The ids of `models` by provider, for each provider that reported usage (`UsagePoolsOptions.modelIds`). */
export function poolModelIds(
	models: readonly { provider: string; id: string }[],
	reports: readonly UsageReport[],
): Record<string, string[]> {
	const byProvider = new Map<string, string[]>(reports.map(report => [report.provider, []]));
	for (const model of models) byProvider.get(model.provider)?.push(model.id);
	return Object.fromEntries(byProvider);
}

/**
 * One entry per subscription pool: `bindings[i]` is `reports[i]`'s pool (`UsageApi.pools`), and only
 * the limits it lists as gates are projected. Reports of one pool merge per `(sharedGroup, id)`, the
 * newer measurement winning (the more constrained on a tie).
 */
export function subscriptionPools(
	reports: readonly UsageReport[],
	bindings: readonly (UsagePoolBinding | undefined)[],
): SubscriptionPool[] {
	const pools = new Map<string, { pool: SubscriptionPool; windows: Map<string, SubscriptionPoolLimit> }>();
	for (let index = 0; index < reports.length; index++) {
		const report = reports[index]!;
		const binding = bindings[index];
		if (!binding) continue;
		let entry = pools.get(binding.pool);
		if (!entry) {
			entry = { pool: { pool: binding.pool, provider: report.provider, limits: [] }, windows: new Map() };
			pools.set(binding.pool, entry);
		}
		const plan = usageSubscriptionPlan(report);
		if (plan && !entry.pool.plan) entry.pool.plan = plan;
		const history = new Map<string, UsagePoolSample[]>();
		for (const sample of binding.history) {
			const samples = history.get(sample.limitId);
			if (samples) samples.push(sample);
			else history.set(sample.limitId, [sample]);
		}
		const gates = new Map(binding.gates.map(gate => [gate.limitId, gate]));
		for (const limit of report.limits) {
			const gate = gates.get(limit.id);
			if (!gate) continue;
			const window = poolLimit(limit, report, gate, binding.reserveFraction, history.get(limit.id));
			const key = `${window.sharedGroup ?? ""}\0${window.id}`;
			const existing = entry.windows.get(key);
			entry.windows.set(key, existing ? mergePoolLimit(existing, window) : window);
		}
	}
	return [...pools.values()].map(({ pool, windows }) => ({ ...pool, limits: [...windows.values()] }));
}

/**
 * Median of the most recent (up to 24) hourly increases of one limit's used fraction. An interval
 * counts only when it spans at most 2 hours, stays inside one window (no reset deadline passed or
 * moved) and does not fall; undefined below 3 such intervals.
 */
export function poolHistoryRate(
	samples: readonly UsagePoolSample[],
): { historicalRate: number; rateIntervals: number } | undefined {
	const points = samples
		.filter(sample => sample.usedFraction !== undefined && Number.isFinite(sample.usedFraction))
		.sort((left, right) => left.recordedAt - right.recordedAt);
	const rates: number[] = [];
	for (let index = points.length - 1; index > 0 && rates.length < MAX_RATE_INTERVALS; index--) {
		const earlier = points[index - 1]!;
		const later = points[index]!;
		const gapMs = later.recordedAt - earlier.recordedAt;
		if (gapMs <= 0 || gapMs > MAX_RATE_GAP_MS || crossesReset(earlier, later)) continue;
		const rate = (later.usedFraction! - earlier.usedFraction!) / (gapMs / HOUR_MS);
		if (rate >= 0) rates.push(rate);
	}
	if (rates.length < MIN_RATE_INTERVALS) return undefined;
	rates.sort((left, right) => left - right);
	const middle = rates.length >> 1;
	const median = rates.length % 2 === 1 ? rates[middle]! : (rates[middle - 1]! + rates[middle]!) / 2;
	return { historicalRate: median, rateIntervals: rates.length };
}

function crossesReset(earlier: UsagePoolSample, later: UsagePoolSample): boolean {
	if (earlier.resetsAt === undefined || later.resetsAt === undefined) return earlier.resetsAt !== later.resetsAt;
	return later.recordedAt >= earlier.resetsAt || Math.abs(later.resetsAt - earlier.resetsAt) > RESET_JITTER_MS;
}

/**
 * A gating limit as a pool window, measured when the limit itself was (`measuredAt`), not when its
 * merged report was. A limit with no telemetry keeps its identity and clock, amounts absent.
 */
function poolLimit(
	limit: UsageLimit,
	report: UsageReport,
	gate: UsagePoolGate,
	reserveFraction: number | undefined,
	history: readonly UsagePoolSample[] | undefined,
): SubscriptionPoolLimit {
	// Retry-after rows carry no measurement: a blocked account reads 100% and its siblings 0%.
	const retryAfter = limit.window?.id === RETRY_AFTER_WINDOW_ID;
	const fraction = retryAfter ? undefined : usedFraction(limit);
	let status: SubscriptionLimitStatus | undefined;
	if (retryAfter) status = isUsageLimitExhausted(limit) ? "blocked" : "unknown";
	else if (isUsageLimitExhausted(limit)) status = "exhausted";
	else status = limit.status;

	const window: SubscriptionPoolLimit = {
		id: limit.id,
		label: limit.label,
		fetchedAt: limit.measuredAt ?? report.fetchedAt,
	};
	if (gate.modelIds !== undefined) window.modelIds = gate.modelIds;
	if (limit.scope.sharedGroup !== undefined) window.sharedGroup = limit.scope.sharedGroup;
	if (limit.window?.durationMs !== undefined) window.durationMs = limit.window.durationMs;
	const resetsAt = windowResetAt(limit.window);
	if (resetsAt !== undefined) window.resetsAt = resetsAt;
	if (limit.window?.incremental === true) window.incremental = true;
	if (fraction !== undefined) window.usedFraction = fraction;
	if (status !== undefined) window.status = status;
	if (limit.uncapped === true) window.uncapped = true;
	if (reserveFraction) window.reserveFraction = reserveFraction;
	const rate = history ? poolHistoryRate(history) : undefined;
	if (rate) Object.assign(window, rate);
	return window;
}

/** One window reported by two reports of a pool: the newer measurement, gating every model either names. */
function mergePoolLimit(current: SubscriptionPoolLimit, next: SubscriptionPoolLimit): SubscriptionPoolLimit {
	let winner: SubscriptionPoolLimit;
	if (next.fetchedAt !== current.fetchedAt) winner = next.fetchedAt > current.fetchedAt ? next : current;
	else winner = moreConstrained(next, current) ? next : current;
	if (current.modelIds === undefined || next.modelIds === undefined) {
		const { modelIds: _modelIds, ...merged } = winner;
		return merged;
	}
	return { ...winner, modelIds: [...new Set([...current.modelIds, ...next.modelIds])] };
}

function moreConstrained(candidate: SubscriptionPoolLimit, current: SubscriptionPoolLimit): boolean {
	const candidateHard = candidate.status === "blocked" || candidate.status === "exhausted";
	const currentHard = current.status === "blocked" || current.status === "exhausted";
	if (candidateHard !== currentHard) return candidateHard;
	return (candidate.usedFraction ?? -1) > (current.usedFraction ?? -1);
}
