import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { getActiveSkills, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { getActiveRules, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { getTab, getTabsMapForTest, listTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ScopedGlobal, type ShardSessionScope, withShardSession } from "@oh-my-pi/pi-utils";

const scopeA: ShardSessionScope = { sessionId: "a", cwd: "/tmp/a" };
const scopeB: ShardSessionScope = { sessionId: "b", cwd: "/tmp/b" };

describe("process globals inside a shard session scope", () => {
	test("a ScopedGlobal is one value outside any session and one per session inside", async () => {
		const slot = new ScopedGlobal<string>();
		slot.set("process");
		withShardSession(scopeA, () => {
			expect(slot.get()).toBeUndefined();
			slot.set("a");
		});
		withShardSession(scopeB, () => slot.set("b"));
		expect(slot.get()).toBe("process");
		expect(withShardSession(scopeA, () => slot.get())).toBe("a");
		expect(withShardSession(scopeB, () => slot.get())).toBe("b");
		// The scope follows async continuations the session starts.
		const later = await withShardSession(scopeA, async () => {
			await Bun.sleep(1);
			return slot.get();
		});
		expect(later).toBe("a");
		expect(slot.getOrCreate(() => "unused")).toBe("process");
	});

	test("agent registry, IRC bus, job manager, skills and rules are per session", () => {
		const processRegistry = AgentRegistry.global();
		const registryA = withShardSession(scopeA, () => AgentRegistry.global());
		const registryB = withShardSession(scopeB, () => AgentRegistry.global());
		expect(registryA).not.toBe(registryB);
		expect(registryA).not.toBe(processRegistry);
		expect(withShardSession(scopeA, () => AgentRegistry.global())).toBe(registryA);
		expect(AgentRegistry.global()).toBe(processRegistry);

		const busA = withShardSession(scopeA, () => IrcBus.global());
		const busB = withShardSession(scopeB, () => IrcBus.global());
		expect(busA).not.toBe(busB);
		expect(withShardSession(scopeB, () => IrcBus.existing())).toBe(busB);

		const manager = new AsyncJobManager({ maxRunningJobs: () => 1 });
		withShardSession(scopeA, () => AsyncJobManager.setInstance(manager));
		expect(withShardSession(scopeA, () => AsyncJobManager.instance())).toBe(manager);
		expect(withShardSession(scopeB, () => AsyncJobManager.instance())).toBeUndefined();
		withShardSession(scopeA, () => AsyncJobManager.setInstance(undefined));

		withShardSession(scopeA, () => setActiveSkills([]));
		withShardSession(scopeA, () => setActiveRules([]));
		expect(withShardSession(scopeB, () => getActiveSkills())).toEqual([]);
		expect(withShardSession(scopeB, () => getActiveRules())).toEqual([]);
	});
});

describe("browser tabs inside a shard session scope", () => {
	test("a tab named main is each session's own, and one session's tab map never lists or finds the other's", () => {
		const tab = (name: string) => ({ name, state: "alive", backend: "worker", info: {}, pending: new Map() }) as never;
		withShardSession(scopeA, () => getTabsMapForTest().set("main", tab("main")));
		expect(withShardSession(scopeA, () => getTab("main")?.name)).toBe("main");
		expect(withShardSession(scopeB, () => getTab("main"))).toBeUndefined();
		expect(withShardSession(scopeB, () => listTabs())).toEqual([]);
		// B opens its own "main": A's tab is untouched, and removing B's leaves A's.
		withShardSession(scopeB, () => getTabsMapForTest().set("main", tab("main")));
		expect(withShardSession(scopeA, () => getTabsMapForTest().size)).toBe(1);
		withShardSession(scopeB, () => getTabsMapForTest().delete("main"));
		expect(withShardSession(scopeA, () => getTab("main")?.name)).toBe("main");
		expect(getTab("main")).toBeUndefined();
		withShardSession(scopeA, () => getTabsMapForTest().delete("main"));
	});
});

describe("process guards of a shard", () => {
	test("exit, chdir and the project directory refuse to serve a session", async () => {
		const script = path.join(import.meta.dir, "fixtures", "shard-guards-probe.ts");
		const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
			stdout: "pipe",
			stderr: "pipe",
			env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
		});
		const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
		expect(stderr).toBe("");
		expect(code).toBe(0);
		expect(JSON.parse(stdout)).toEqual({
			outsideSession: "ShardProjectDirError",
			insideSessionStrict: "ShardProjectDirError",
			insideSessionLoose: "/tmp/session-cwd",
			fallbacks: 1,
			setProjectDir: "ShardProjectDirError",
			exit: "ShardProcessExitError",
			chdir: "Error",
			launchDir: "launch-dir-is-process-cwd",
		});
	});
});
