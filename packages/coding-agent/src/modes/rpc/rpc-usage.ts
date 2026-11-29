/**
 * Subscription usage per provider for an RPC host's model picker (Borg shows "62% left" beside each
 * provider). Built from the session's usage reports, the same ones the TUI's status line reads.
 */
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";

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
