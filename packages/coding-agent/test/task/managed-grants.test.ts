/**
 * Plan 079: in a managed session the host's routing policy grants (it picks only routes the owner ranked
 * in Borg Settings › Models), so every available chat model is approvable and `task.perCallModelAllow` is
 * the only narrowing. Unmanaged grant behavior is unchanged.
 */
import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	assertPerCallModelApproved,
	PerCallModelError,
	type PerCallModelGrants,
} from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { managedGrantsFor } from "@oh-my-pi/pi-coding-agent/task/managed/offers";
import type { EffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const target = createMockModel({ id: "target" });
const other = createMockModel({ id: "other" });
const parent = createMockModel({ id: "parent" });
const chat = [target, other, parent];
const registry = { getAll: () => chat, getAvailable: () => chat };

function approved(model: Model, grants: PerCallModelGrants): boolean {
	try {
		assertPerCallModelApproved(model, grants, registry);
		return true;
	} catch (error) {
		if (!(error instanceof PerCallModelError)) throw error;
		return false;
	}
}

/** Grants of a bundled `reviewer` whose own frontmatter, role list and live parent all name `other`/`parent`. */
const ordinary = (settings: Settings, extra: Partial<PerCallModelGrants> = {}): PerCallModelGrants => ({
	settings,
	agentName: "reviewer",
	agentSource: "bundled",
	agentModel: ["mock/other"],
	parentModelPattern: "mock/parent",
	...extra,
});

const isolated = (extra: Record<string, unknown> = {}) =>
	Settings.isolated({ modelRoles: { smol: "mock/other", slow: "mock/parent", default: "mock/other" }, ...extra });

describe("managed approval", () => {
	it("approves every available chat model; unmanaged approval still needs a role, frontmatter or the parent", () => {
		const settings = isolated();
		for (const model of chat) expect(approved(model, ordinary(settings, { managed: true }))).toBe(true);
		expect(approved(other, ordinary(settings))).toBe(true);
		expect(approved(parent, ordinary(settings))).toBe(true);
		expect(approved(target, ordinary(settings))).toBe(false);
	});

	it("task.perCallModelAllow still narrows", () => {
		const grants = ordinary(isolated({ "task.perCallModelAllow": ["mock/target"] }), { managed: true });
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
		expect(approved(parent, grants)).toBe(false);
	});

	it("the grants of a managed offer are managed", () => {
		const session = { settings: isolated(), getActiveModel: () => parent } as unknown as ToolSession;
		const policy = {
			agent: { name: "reviewer", source: "bundled", model: ["mock/other"] },
		} as unknown as EffectiveSubagentPolicy;
		const grants = managedGrantsFor(session, policy);
		expect(grants.managed).toBe(true);
		expect(approved(target, grants)).toBe(true);
	});
});
