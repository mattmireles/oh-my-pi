import { describe, expect, it } from "bun:test";
import type { UsageLimit, UsagePoolBinding, UsagePoolGate, UsagePoolSample, UsageReport } from "@oh-my-pi/pi-ai";
import { parseCursorIndividualUsage } from "@oh-my-pi/pi-ai/usage/cursor";
import {
	poolHistoryRate,
	poolModelIds,
	subscriptionPools,
	subscriptionUsage,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-usage";

const scope = { provider: "anthropic" } as never;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00Z");
const POOL_A = "a".repeat(64);
const POOL_B = "b".repeat(64);

function limit(overrides: Partial<UsageLimit> & Pick<UsageLimit, "id">): UsageLimit {
	return {
		label: overrides.id,
		scope: { provider: "anthropic" },
		amount: { usedFraction: 0.5, unit: "percent" },
		...overrides,
	};
}

function report(limits: UsageLimit[], fetchedAt = T0, plan?: string): UsageReport {
	return { provider: "anthropic", fetchedAt, limits, ...(plan ? { metadata: { subscriptionPlan: plan } } : {}) };
}

/** `report`'s pool with every limit gating every model, unless `gates` says otherwise. */
function binding(
	pool: string,
	of: UsageReport,
	options: { history?: UsagePoolSample[]; gates?: UsagePoolGate[]; reserveFraction?: number } = {},
): UsagePoolBinding {
	return {
		pool,
		gates: options.gates ?? of.limits.map(entry => ({ limitId: entry.id })),
		...(options.reserveFraction === undefined ? {} : { reserveFraction: options.reserveFraction }),
		history: options.history ?? [],
	};
}

/** Hourly samples of one window at the given used fractions. */
function hourly(fractions: number[], resetsAt = T0 + 100 * HOUR): UsagePoolSample[] {
	return fractions.map((usedFraction, index) => ({
		limitId: "7d",
		recordedAt: T0 + index * HOUR,
		usedFraction,
		resetsAt,
	}));
}

describe("subscription usage for a host's model picker", () => {
	it("reads every window's used fraction from whatever amounts the provider reported", () => {
		const reports = [
			{
				provider: "anthropic",
				fetchedAt: 1,
				metadata: { subscriptionPlan: "Max 20x" },
				limits: [
					{
						id: "5h",
						label: "Session",
						scope,
						window: { id: "5h", label: "5 Hour", resetsAt: 99 },
						amount: { usedFraction: 0.38, unit: "percent" },
					},
					{ id: "7d", label: "Weekly", scope, amount: { remainingFraction: 0.25, unit: "percent" } },
					{ id: "tok", label: "Tokens", scope, amount: { used: 30, limit: 120, unit: "tokens" } },
					{ id: "x", label: "Unknown", scope, amount: { unit: "tokens" } },
				],
			},
			{
				provider: "cursor",
				fetchedAt: 1,
				limits: [{ id: "m", label: "Monthly", scope, amount: { unit: "percent", used: 12 } }],
			},
			{ provider: "empty", fetchedAt: 1, limits: [] },
		] as unknown as UsageReport[];
		expect(subscriptionUsage(reports)).toEqual([
			{
				provider: "anthropic",
				plan: "Max 20x",
				windows: [
					{ label: "5 Hour", usedFraction: 0.38, resetsAt: 99 },
					{ label: "Weekly", usedFraction: 0.75 },
					{ label: "Tokens", usedFraction: 0.25 },
				],
			},
			{ provider: "cursor", windows: [{ label: "Monthly", usedFraction: 0.12 }] },
		]);
	});
});

describe("subscription pools for a scheduler", () => {
	it("projects each gating window with its models, reserve and clock; keeps unknown telemetry; drops the rest", () => {
		const source = report(
			[
				limit({
					id: "5h",
					label: "Session",
					scope: { provider: "anthropic", shared: true },
					window: { id: "5h", label: "5 Hour", durationMs: 5 * HOUR, resetsAt: T0 + 2 * HOUR },
					amount: { usedFraction: 0.2, unit: "percent" },
					status: "ok",
				}),
				// Claude scopes model-family weekly caps by `scope.tier`; applicability comes from the gate.
				limit({
					id: "anthropic:7d:opus",
					label: "Opus weekly",
					scope: { provider: "anthropic", tier: "opus" },
					window: { id: "7d", label: "7 Day", durationMs: 168 * HOUR, resetsAt: T0 + 90 * HOUR },
					amount: { usedFraction: 0.9, unit: "percent" },
					status: "warning",
				}),
				limit({
					id: "nothing",
					window: { id: "7d", label: "7 Day", durationMs: 168 * HOUR },
					amount: { unit: "tokens" },
				}),
				limit({ id: "anthropic:extra", amount: { used: 12, limit: 100, unit: "usd" } }),
			],
			T0 - 5_000,
			"Max 20x",
		);
		const pools = subscriptionPools(
			[source],
			[
				binding(POOL_A, source, {
					gates: [
						{ limitId: "5h" },
						{ limitId: "anthropic:7d:opus", modelIds: ["claude-opus-5-5"] },
						{ limitId: "nothing" },
					],
					reserveFraction: 0.1,
				}),
			],
		);
		expect(pools).toEqual([
			{
				pool: POOL_A,
				provider: "anthropic",
				plan: "Max 20x",
				limits: [
					{
						id: "5h",
						label: "Session",
						durationMs: 5 * HOUR,
						resetsAt: T0 + 2 * HOUR,
						usedFraction: 0.2,
						status: "ok",
						reserveFraction: 0.1,
						fetchedAt: T0 - 5_000,
					},
					{
						id: "anthropic:7d:opus",
						label: "Opus weekly",
						modelIds: ["claude-opus-5-5"],
						durationMs: 168 * HOUR,
						resetsAt: T0 + 90 * HOUR,
						usedFraction: 0.9,
						status: "warning",
						reserveFraction: 0.1,
						fetchedAt: T0 - 5_000,
					},
					{ id: "nothing", label: "nothing", durationMs: 168 * HOUR, reserveFraction: 0.1, fetchedAt: T0 - 5_000 },
				],
			},
		]);
	});

	it("counts one (sharedGroup, id) once per pool and keeps distinct ids of one group apart", () => {
		const shared = { provider: "anthropic", sharedGroup: "weekly-cap" } as const;
		const first = report([
			limit({ id: "weekly:pro", scope: shared, amount: { usedFraction: 0.3, unit: "percent" } }),
			limit({ id: "weekly:flash", scope: shared, amount: { usedFraction: 0.35, unit: "percent" } }),
		]);
		const second = report([
			limit({ id: "weekly:pro", scope: shared, amount: { usedFraction: 0.4, unit: "percent" } }),
		]);
		const [pool] = subscriptionPools([first, second], [binding(POOL_A, first), binding(POOL_A, second)]);
		// Same clock: the more constrained copy of `weekly:pro` stands for both reports.
		expect(pool!.limits).toEqual([
			{ id: "weekly:pro", label: "weekly:pro", sharedGroup: "weekly-cap", usedFraction: 0.4, fetchedAt: T0 },
			{ id: "weekly:flash", label: "weekly:flash", sharedGroup: "weekly-cap", usedFraction: 0.35, fetchedAt: T0 },
		]);
	});

	it("keeps separate subscriptions apart and merges reports of one subscription", () => {
		const weekly = (usedFraction: number) => limit({ id: "7d", amount: { usedFraction, unit: "percent" } });
		const reports = [
			report([weekly(0.1)], T0),
			report([weekly(0.8)], T0),
			report([weekly(0.2)], T0 + 60_000),
			report([weekly(1)]),
		];
		const pools = subscriptionPools(reports, [
			binding(POOL_A, reports[0]!),
			binding(POOL_B, reports[1]!),
			binding(POOL_A, reports[2]!),
			undefined,
		]);
		expect(pools.map(pool => [pool.pool, pool.limits.map(window => window.usedFraction)])).toEqual([
			[POOL_A, [0.2]],
			[POOL_B, [0.8]],
		]);
	});

	it("dates a carried-over window by its own measurement, so a newer report's stale copy loses", () => {
		const carried = report(
			[
				limit({ id: "5h", amount: { usedFraction: 0.6, unit: "percent" } }),
				limit({ id: "7d", amount: { usedFraction: 0.2, unit: "percent" }, measuredAt: T0 - HOUR }),
			],
			T0 + 60_000,
		);
		const fresh = report([limit({ id: "7d", amount: { usedFraction: 0.3, unit: "percent" } })], T0);
		const [pool] = subscriptionPools([carried, fresh], [binding(POOL_A, carried), binding(POOL_A, fresh)]);
		expect(pool!.limits.map(window => [window.id, window.usedFraction, window.fetchedAt])).toEqual([
			["5h", 0.6, T0 + 60_000],
			["7d", 0.3, T0],
		]);
	});

	it("marks an incremental regeneration tick instead of presenting it as a reset", () => {
		const source = report([
			limit({
				id: "synthetic:usd:7d",
				window: { id: "7d", label: "7d", durationMs: 168 * HOUR, resetsAt: T0 + HOUR, incremental: true },
			}),
			limit({ id: "7d", window: { id: "7d", label: "7 Day", resetsAt: T0 + 90 * HOUR } }),
		]);
		const [pool] = subscriptionPools([source], [binding(POOL_A, source)]);
		expect(pool!.limits.map(window => [window.id, window.resetsAt, window.incremental])).toEqual([
			["synthetic:usd:7d", T0 + HOUR, true],
			["7d", T0 + 90 * HOUR, undefined],
		]);
	});

	it("reports exhaustion and blocks only on proof, never from a low remaining fraction", () => {
		const source = report([
			limit({ id: "low", amount: { remainingFraction: 0.01, unit: "percent" } }),
			limit({ id: "spent", amount: { used: 100, limit: 100, unit: "requests" } }),
			limit({ id: "said", amount: { usedFraction: 0.7, unit: "percent" }, status: "exhausted" }),
			limit({
				id: "retry-after",
				window: { id: "retry-after", label: "Retry-after", resetsAt: T0 + HOUR },
				amount: { usedFraction: 1, unit: "unknown" },
				status: "exhausted",
			}),
			limit({
				id: "retry-after:sibling",
				window: { id: "retry-after", label: "Retry-after" },
				amount: { usedFraction: 0, unit: "unknown" },
				status: "ok",
			}),
			limit({ id: "free", amount: { unit: "requests" }, status: "ok", uncapped: true }),
		]);
		const [pool] = subscriptionPools([source], [binding(POOL_A, source)]);
		expect(pool!.limits.map(window => [window.id, window.status, window.usedFraction, window.uncapped])).toEqual([
			["low", undefined, 0.99, undefined],
			["spent", "exhausted", 1, undefined],
			["said", "exhausted", 0.7, undefined],
			["retry-after", "blocked", undefined, undefined],
			["retry-after:sibling", "unknown", undefined, undefined],
			["free", "ok", undefined, true],
		]);
	});

	it("attaches the window's own history rate", () => {
		const source = report([
			limit({ id: "7d", window: { id: "7d", label: "7 Day", resetsAt: T0 + 100 * HOUR } }),
			limit({ id: "5h" }),
		]);
		const [pool] = subscriptionPools(
			[source],
			[binding(POOL_A, source, { history: hourly([0.1, 0.12, 0.15, 0.16]) })],
		);
		expect(pool!.limits.map(window => [window.id, window.historicalRate, window.rateIntervals])).toEqual([
			["7d", expect.closeTo(0.02, 10), 3],
			["5h", undefined, undefined],
		]);
	});

	it("lists the known model ids of each provider that reported usage", () => {
		const models = [
			{ provider: "anthropic", id: "claude-opus-5-5" },
			{ provider: "openai", id: "gpt-6" },
			{ provider: "anthropic", id: "claude-sonnet-5-5" },
		];
		expect(poolModelIds(models, [report([]), { provider: "cursor", fetchedAt: T0, limits: [] }])).toEqual({
			anthropic: ["claude-opus-5-5", "claude-sonnet-5-5"],
			cursor: [],
		});
	});

	it("projects Cursor legacy monthly split pools with cycle durationMs and explicit modelIds", () => {
		const cycleStart = Date.parse("2026-03-01T00:00:00.000Z");
		const cycleEnd = Date.parse("2026-04-01T00:00:00.000Z");
		const cursorReport = parseCursorIndividualUsage(
			{
				billingCycleStart: new Date(cycleStart).toISOString(),
				billingCycleEnd: new Date(cycleEnd).toISOString(),
				individualUsage: {
					plan: { enabled: true, limit: 40000, autoPercentUsed: 15, apiPercentUsed: 65 },
				},
			},
			T0,
		);
		expect(cursorReport).not.toBeNull();
		const [pool] = subscriptionPools(
			[cursorReport!],
			[
				binding(POOL_A, cursorReport!, {
					gates: [
						{ limitId: "cursor:usd:individual-auto", modelIds: ["grok-4.7-fast"] },
						{ limitId: "cursor:usd:individual-api", modelIds: ["claude-opus-5-5"] },
					],
				}),
			],
		);
		expect(pool).toEqual({
			pool: POOL_A,
			provider: "cursor",
			limits: [
				{
					id: "cursor:usd:individual-auto",
					label: "Cursor Models",
					modelIds: ["grok-4.7-fast"],
					durationMs: 31 * 24 * HOUR,
					resetsAt: cycleEnd,
					usedFraction: 0.15,
					status: "ok",
					fetchedAt: T0,
				},
				{
					id: "cursor:usd:individual-api",
					label: "Other Models",
					modelIds: ["claude-opus-5-5"],
					durationMs: 31 * 24 * HOUR,
					resetsAt: cycleEnd,
					usedFraction: 0.65,
					status: "ok",
					fetchedAt: T0,
				},
			],
		});
	});
});

describe("pool history rate", () => {
	it("takes the median of non-negative hourly rates", () => {
		expect(poolHistoryRate(hourly([0.1, 0.11, 0.14, 0.14, 0.2]))).toEqual({
			historicalRate: expect.closeTo(0.02, 10),
			rateIntervals: 4,
		});
	});

	it("drops intervals longer than two hours", () => {
		const samples = hourly([0.1, 0.11, 0.12, 0.13]);
		samples[3]!.recordedAt = samples[2]!.recordedAt + 2 * HOUR + 1;
		expect(poolHistoryRate(samples)).toBeUndefined();
		samples[3]!.recordedAt = samples[2]!.recordedAt + 2 * HOUR;
		expect(poolHistoryRate(samples)?.rateIntervals).toBe(3);
	});

	it("drops intervals that cross or move a reset, and falls", () => {
		const crossed = hourly([0.1, 0.2, 0.3, 0.4], T0 + 2 * HOUR);
		expect(poolHistoryRate(crossed)).toBeUndefined();

		const renewed = [
			...hourly([0.1, 0.2, 0.3], T0 + 100 * HOUR),
			{ limitId: "7d", recordedAt: T0 + 3 * HOUR, usedFraction: 0.35, resetsAt: T0 + 200 * HOUR },
		];
		expect(poolHistoryRate(renewed)).toBeUndefined();

		expect(poolHistoryRate(hourly([0.5, 0.6, 0.1, 0.2]))).toBeUndefined();
	});

	it("needs three intervals and uses at most the 24 most recent", () => {
		expect(poolHistoryRate(hourly([0.1, 0.2, 0.3]))).toBeUndefined();
		// 30 intervals: the 6 oldest grow by 0.05/h, the 24 newest by 0.001/h.
		const fractions = [0];
		for (let step = 1; step <= 30; step++) fractions.push(fractions[step - 1]! + (step <= 6 ? 0.05 : 0.001));
		expect(poolHistoryRate(hourly(fractions))).toEqual({
			historicalRate: expect.closeTo(0.001, 10),
			rateIntervals: 24,
		});
	});
});
