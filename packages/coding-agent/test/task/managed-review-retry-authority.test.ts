/**
 * Protocol 2 `retry` authority is valid only when its class agrees with its role: review roles
 * retry as `reviews` and no other role does. Review slots are rowless (one `hold`, no `rows` or
 * `holds` on the wire), as the CLI emits them. Checked on the answer the policy returns, no provider.
 */
import { describe, expect, it } from "bun:test";
import { authorizationsFromAnswer, type DispatchContext } from "@oh-my-pi/pi-coding-agent/task/managed/authorization";
import type { ManagedOffer } from "@oh-my-pi/pi-coding-agent/task/managed/types";

const DIGEST = "a".repeat(64);
const ROUTES = ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"];
/** An explicitly ranked LunaRoute offer: a review board may rank it, a non-review terminal fallback may not retry on it. */
const LUNA = "lunaroute/glm-5.3";

/** One call with one item offered only `route` as `offer-0`, optionally claiming plan `rows`. */
function routedContext(route: string, agent: string, rows?: number[]): DispatchContext {
	const ctx = context(agent);
	ctx.items[0]!.offers = [
		{
			offer: "offer-0",
			harness: "omp",
			route,
			displayName: route,
			levels: ["high"],
			pool: null,
		} satisfies ManagedOffer,
	];
	if (rows) ctx.items[0]!.rows = rows;
	return ctx;
}

/** One call with one item per agent; item `i` is offered `ROUTES[i]` as `offer-i`. */
function context(...agents: string[]): DispatchContext {
	return {
		root: "root-1",
		cwd: "/tmp/worktree",
		call: "call-1",
		attempt: 1,
		items: agents.map((agent, i) => ({
			item: String(i),
			agent,
			offers: [
				{
					offer: `offer-${i}`,
					harness: "omp",
					route: ROUTES[i]!,
					displayName: ROUTES[i]!,
					levels: ["high"],
					pool: null,
				} satisfies ManagedOffer,
			],
		})),
	};
}

/** A decision for item `i` at `tier`, retrying as its own class at that tier unless overridden. */
function decision(i: number, tier: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		item: String(i),
		offer: `offer-${i}`,
		harness: "omp",
		route: ROUTES[i],
		pool: null,
		level: "high",
		class: "reviews",
		tier,
		reason: "Reviews: ranked independent routes",
		hold: `h-${i}`,
		retry: { digest: DIGEST, tiers: [tier] },
		...overrides,
	};
}

const answer = (...decisions: Record<string, unknown>[]): Record<string, unknown> => ({ protocol: 2, decisions });

describe("protocol 2 replacement authority follows the role's class", () => {
	it("phase-review-first keeps tier B, digest, offer and route on one rowless hold", () => {
		const [auth] = authorizationsFromAnswer(answer(decision(0, "B")), context("phase-review-first"));
		expect(auth).toMatchObject({
			kind: "route",
			protocol: 2,
			agent: "phase-review-first",
			offer: "offer-0",
			route: ROUTES[0],
			holds: ["h-0"],
			decision: { class: "reviews", tier: "B" },
			reviewRetry: { digest: DIGEST, tiers: ["B"] },
		});
		expect(auth).not.toHaveProperty("retry");
		expect(auth).not.toHaveProperty("rows");
	});

	it("two rowless frontier-reviewer slots both keep tier S", () => {
		const auths = authorizationsFromAnswer(
			answer(decision(0, "S"), decision(1, "S")),
			context("frontier-reviewer", "frontier-reviewer"),
		);
		expect(auths.map(a => [a.offer, a.holds, a.reviewRetry])).toEqual([
			["offer-0", ["h-0"], { digest: DIGEST, tiers: ["S"] }],
			["offer-1", ["h-1"], { digest: DIGEST, tiers: ["S"] }],
		]);
		expect(auths.map(a => a.retry)).toEqual([undefined, undefined]);
	});

	it("implementation traffic keeps its rows, non-review class and tier A", () => {
		const ctx = context("task");
		ctx.items[0]!.rows = [1];
		const [auth] = authorizationsFromAnswer(
			answer(decision(0, "A", { class: "software-engineering", rows: [1] })),
			ctx,
		);
		expect(auth).toMatchObject({
			rows: [1],
			holds: ["h-0"],
			decision: { class: "software-engineering", tier: "A" },
			retry: { digest: DIGEST, tiers: ["A"] },
		});
	});

	it.each([
		["a non-review role claiming reviews", ["task"], { class: "reviews" }],
		["a phase review role claiming software-engineering", ["phase-review-first"], { class: "software-engineering" }],
		[
			"a frontier review role claiming software-engineering",
			["frontier-reviewer"],
			{ class: "software-engineering" },
		],
		["a short digest", ["phase-review-first"], { retry: { digest: "a".repeat(63), tiers: ["B"] } }],
		["an upper-case digest", ["phase-review-first"], { retry: { digest: "A".repeat(64), tiers: ["B"] } }],
		["a tier outside the board", ["phase-review-first"], { tier: "Z", retry: { digest: DIGEST, tiers: ["Z"] } }],
		["a first tier that is not the decision's", ["phase-review-first"], { retry: { digest: DIGEST, tiers: ["S"] } }],
		["two tiers for one hold", ["phase-review-first"], { retry: { digest: DIGEST, tiers: ["B", "A"] } }],
	] as const)("refuses %s", (_label, agents, overrides) => {
		expect(() => authorizationsFromAnswer(answer(decision(0, "B", overrides)), context(...agents))).toThrow(
			"invalid replacement authority",
		);
	});

	it("refuses a review retry on a pinned slot", () => {
		const ctx = context("phase-review-first");
		ctx.items[0]!.pin = ROUTES[0];
		expect(() => authorizationsFromAnswer(answer(decision(0, "B")), ctx)).toThrow("invalid replacement authority");
	});

	it.each([
		["second-opinion-reviewer", "A"],
		["second-opinion-lite-reviewer", "B"],
		["second-opinion-hardcore-reviewer", "S"],
		["intent-reviewer", "C"],
	] as const)("%s keeps a ranked LunaRoute review route's reviewRetry, never retry", (agent, tier) => {
		const [auth] = authorizationsFromAnswer(
			answer(decision(0, tier, { route: LUNA, class: "reviews" })),
			routedContext(LUNA, agent),
		);
		expect(auth).toMatchObject({
			route: LUNA,
			agent,
			holds: ["h-0"],
			decision: { class: "reviews", tier },
			reviewRetry: { digest: DIGEST, tiers: [tier] },
		});
		expect(auth).not.toHaveProperty("retry");
		expect(auth).not.toHaveProperty("rows");
	});

	it("refuses a non-review retry on a LunaRoute terminal route", () => {
		expect(() =>
			authorizationsFromAnswer(
				answer(decision(0, "A", { route: LUNA, class: "software-engineering" })),
				routedContext(LUNA, "task"),
			),
		).toThrow("invalid replacement authority");
	});

	it("refuses a review retry on a claimed plan row", () => {
		const ctx = routedContext(LUNA, "second-opinion-reviewer", [1]);
		expect(() => authorizationsFromAnswer(answer(decision(0, "B", { route: LUNA, rows: [1] })), ctx)).toThrow(
			"invalid replacement authority",
		);
	});

	it("refuses a review slot that forges plan rows it never claimed", () => {
		expect(() =>
			authorizationsFromAnswer(
				answer(decision(0, "B", { route: LUNA, rows: [1] })),
				routedContext(LUNA, "second-opinion-reviewer"),
			),
		).toThrow("mismatched binding or holds");
	});
});
