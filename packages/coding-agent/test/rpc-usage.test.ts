import { describe, expect, it } from "bun:test";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { subscriptionUsage } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-usage";

const scope = { provider: "anthropic" } as never;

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
