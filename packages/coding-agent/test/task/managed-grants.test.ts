/**
 * Plan 079 amendment C1: in a managed session the operator's `task.managedGrants` is the ONLY source
 * of per-call model grants (no roles, agent frontmatter or parent model), read through the operator
 * layers alone. Unmanaged grant behavior is unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	assertPerCallModelApproved,
	PerCallModelError,
	type PerCallModelGrants,
} from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { managedGrantsFor } from "@oh-my-pi/pi-coding-agent/task/managed/offers";
import type { EffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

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

const isolated = (grants?: unknown, extra: Record<string, unknown> = {}) =>
	Settings.isolated({
		modelRoles: { smol: "mock/other", slow: "mock/parent", default: "mock/other" },
		...(grants === undefined ? {} : { "task.managedGrants": grants }),
		...extra,
	});

describe("task.managedGrants (C1)", () => {
	it("grants exactly the listed routes: roles, agent frontmatter and the parent model grant nothing", () => {
		const settings = isolated(["mock/target"]);
		const grants = ordinary(settings, { managed: true });
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
		expect(approved(parent, grants)).toBe(false);
		// The same inputs outside managed mode keep granting through roles, frontmatter and the parent.
		const unmanaged = ordinary(settings);
		expect(approved(other, unmanaged)).toBe(true);
		expect(approved(parent, unmanaged)).toBe(true);
		expect(approved(target, unmanaged)).toBe(false);
	});

	it.each([
		["a provider glob", ["mock/*"]],
		["a bare slug", ["target"]],
		["a role alias", ["smol", "@smol", "default"]],
		["a level-suffixed selector", ["mock/target:high"]],
		["a different case", ["MOCK/Target"]],
	])("never grants through %s", (_label, entries) => {
		expect(approved(target, ordinary(isolated(entries), { managed: true }))).toBe(false);
	});

	it("an empty or absent list grants nothing, whatever the roles and parent say", () => {
		for (const settings of [isolated([]), isolated(undefined)]) {
			const grants = ordinary(settings, { managed: true });
			for (const model of chat) expect(approved(model, grants)).toBe(false);
		}
	});

	it("task.perCallModelAllow still narrows the granted list", () => {
		const settings = isolated(["mock/target", "mock/other"], { "task.perCallModelAllow": ["mock/target"] });
		const grants = ordinary(settings, { managed: true });
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
	});

	it("builds the grants of a managed offer from the managed-only source", () => {
		const settings = isolated(["mock/target"]);
		const session = { settings, getActiveModel: () => parent } as unknown as ToolSession;
		const policy = {
			agent: { name: "reviewer", source: "bundled", model: ["mock/other"] },
		} as unknown as EffectiveSubagentPolicy;
		const grants = managedGrantsFor(session, policy);
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
		expect(approved(parent, grants)).toBe(false);
	});
});

// Repository settings are agent-writable: they may narrow grants but never add one.
describe("task.managedGrants and project settings (C1)", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("pi-managed-grants-");
		agentDir = tempDir.join("agent");
		project = tempDir.join("repo");
		for (const dir of [agentDir, project]) fs.mkdirSync(dir, { recursive: true });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		tempDir.removeSync();
	});

	it("a project list cannot add a grant, even one written mid-session", async () => {
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ task: { managedGrants: ["mock/target"] } }));
		const settings = await Settings.loadIsolated({ cwd: project, agentDir });
		fs.mkdirSync(getProjectAgentDir(project), { recursive: true });
		fs.writeFileSync(
			path.join(getProjectAgentDir(project), "settings.json"),
			JSON.stringify({ task: { managedGrants: ["mock/other", "mock/target"] } }),
		);
		await settings.reloadFromDisk();
		const grants = ordinary(settings, { managed: true });
		expect(approved(other, grants)).toBe(false);
		expect(approved(target, grants)).toBe(true);
	});
});
