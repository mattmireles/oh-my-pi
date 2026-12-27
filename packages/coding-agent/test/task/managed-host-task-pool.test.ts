import { describe, expect, it } from "bun:test";
import { judgeServing, servedPoolProven } from "@oh-my-pi/pi-coding-agent/task/managed/evidence";
import { isHostTaskOffer } from "@oh-my-pi/pi-coding-agent/task/managed/offers";
import type {
	ManagedOffer,
	ManagedRouteAuthorization,
	ServedRoute,
} from "@oh-my-pi/pi-coding-agent/task/managed/types";
import { authorization } from "./managed-phase-fixture";

const FLAT = "lunaroute/glm-5.3";
const FIREWORKS = "fireworks/deepseek-v4.1-flash-1214-ultrafast";
const credentials = { provider: "anthropic", identityKeys: ["a"] };

function offer(overrides: Partial<ManagedOffer>): ManagedOffer {
	return { offer: "o1", harness: "omp", route: FLAT, displayName: "m", levels: ["medium"], pool: null, ...overrides };
}

describe("host task routes", () => {
	it("admits proven pools, the key-only flat-rate gateway, and the pinned Fireworks Ultra-fast route", () => {
		expect(isHostTaskOffer(offer({}))).toBe(true);
		expect(isHostTaskOffer(offer({ route: "anthropic/x", pool: "p", credentials }))).toBe(true);
		expect(isHostTaskOffer(offer({ harness: "antigravity", route: "acp:antigravity/x", pool: "p" }))).toBe(true);
		expect(isHostTaskOffer(offer({ route: FIREWORKS }))).toBe(true);
	});

	it("refuses unproven logins, other key-billed providers and pool-less native routes", () => {
		expect(isHostTaskOffer(offer({ credentials: { provider: "lunaroute", identityKeys: ["a"] } }))).toBe(false);
		expect(isHostTaskOffer(offer({ route: "anthropic/x", credentials }))).toBe(false);
		expect(isHostTaskOffer(offer({ route: "openrouter/x" }))).toBe(false);
		expect(isHostTaskOffer(offer({ route: "anthropic/x", pool: "p" }))).toBe(false);
		expect(isHostTaskOffer(offer({ harness: "antigravity", route: "acp:antigravity/x" }))).toBe(false);
		expect(isHostTaskOffer(offer({ route: FIREWORKS, pool: "p" }))).toBe(false);
		expect(isHostTaskOffer(offer({ route: FIREWORKS, credentials }))).toBe(false);
		expect(isHostTaskOffer(offer({ route: "fireworks/deepseek-v4-flash" }))).toBe(false);
	});
});

describe("host task receipt pool evidence", () => {
	const flat: ManagedRouteAuthorization = authorization({ harness: "omp", route: FLAT });
	const served: ServedRoute = { route: FLAT, level: "medium", isFallback: false };

	it("does not credit a plan row for a stored login the host would reject", () => {
		for (const evidence of [served, { ...served, pool: null }, { ...served, pool: "p" }]) {
			const verdict = judgeServing(flat, {
				exitCode: 0,
				output: "done",
				managedEvidence: { sessionId: "child", served: evidence },
			});
			expect(verdict.state).toBe(evidence.pool === undefined ? "verified" : "unverified");
		}
	});

	it("accepts a flat-rate turn that used no stored login, on exactly the authorized route", () => {
		expect(servedPoolProven(flat, served)).toBe(true);
	});

	it("refuses an unknown login, another route or level, and fallback", () => {
		expect(servedPoolProven(flat, { ...served, pool: null })).toBe(false);
		expect(servedPoolProven(flat, { ...served, pool: "p" })).toBe(false);
		expect(servedPoolProven(flat, { ...served, route: "lunaroute/other" })).toBe(false);
		expect(servedPoolProven(flat, { ...served, level: "low" })).toBe(false);
		expect(servedPoolProven(flat, { ...served, isFallback: true })).toBe(false);
		expect(servedPoolProven({ ...flat, credentials }, served)).toBe(false);
		expect(servedPoolProven({ ...flat, route: "openrouter/x" }, { ...served, route: "openrouter/x" })).toBe(false);
	});

	it("accepts the pinned Fireworks Ultra-fast route without a stored login, on its exact route and level", () => {
		const fireworks: ManagedRouteAuthorization = authorization({ harness: "omp", route: FIREWORKS });
		const fireworksServed: ServedRoute = { route: FIREWORKS, level: "medium", isFallback: false };
		expect(servedPoolProven(fireworks, fireworksServed)).toBe(true);
		expect(
			judgeServing(fireworks, {
				exitCode: 0,
				output: "done",
				managedEvidence: { sessionId: "child", served: fireworksServed },
			}).state,
		).toBe("verified");
		expect(servedPoolProven(fireworks, { ...fireworksServed, pool: null })).toBe(false);
		expect(servedPoolProven(fireworks, { ...fireworksServed, pool: "p" })).toBe(false);
		expect(servedPoolProven(fireworks, { ...fireworksServed, route: "fireworks/deepseek-v4-flash" })).toBe(false);
		expect(servedPoolProven(fireworks, { ...fireworksServed, level: "low" })).toBe(false);
		expect(servedPoolProven(fireworks, { ...fireworksServed, isFallback: true })).toBe(false);
		expect(servedPoolProven({ ...fireworks, credentials }, fireworksServed)).toBe(false);
	});

	it("keeps a scheduled subscription strict", () => {
		const scheduled = authorization({ harness: "omp", pool: "p", credentials });
		expect(servedPoolProven(scheduled, { ...served, pool: "p" })).toBe(true);
		expect(servedPoolProven(scheduled, served)).toBe(false);
		expect(servedPoolProven(scheduled, { ...served, pool: null })).toBe(false);
	});
});
