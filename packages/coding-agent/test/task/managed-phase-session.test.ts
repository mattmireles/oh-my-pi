/**
 * Plan 079 Phase 4 audit fix (§2): a managed root session keeps its phase journal in the transcript it
 * writes, so `/new` and `switchSession` must move the root onto the new transcript and back, never carrying
 * one session's armed state, phase or attempts into another's file. Runs a real `createAgentSession`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { MANAGED_JOURNAL_TYPE } from "@oh-my-pi/pi-coding-agent/task/managed/journal";
import { armManagedRootForSkill, managedRootById } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { TempDir } from "@oh-my-pi/pi-utils";
import { openMockSession } from "../helpers/Ucodingagen10";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("managed root journal follows the session transcript", () => {
	it("/new starts clean, and switching back restores the first transcript's phase as unconfirmed", async () => {
		const dir = await TempDir.create("omp-managed-session-");
		const auth = await AuthStorage.create(dir.join("auth.db"), { usagePoolKeyPath: dir.join("usage-pool.key") });
		const sourceId = "managed-session-journal";
		registerMockApi(sourceId);
		auth.keys.setRuntime("mock", "test-key");
		const model = createMockModel({ id: "worker", handler: () => ({ content: ["Done."] }) });
		const session = await openMockSession(dir, auth, {
			model,
			settings: Settings.isolated({ "compaction.enabled": false, "marketplace.autoUpdate": "off" }),
			subagentPolicy: ["/usr/bin/false"],
			toolNames: ["read"],
		});
		cleanups.push(async () => {
			await session.dispose();
			unregisterCustomApis(sourceId);
			auth.close();
			await dir.remove();
		});
		await session.prompt("Parent work.");
		const managed = managedRootById(session.sessionId)!;
		const cwd = session.sessionManager.getCwd();
		armManagedRootForSkill(managed, "execute-plan");
		managed.bindPhase(
			{ cwd, path: "README/Plans/079-x.md", phase: 3, digest: "digest-1", generation: 1, ordinals: [1] },
			[],
		);
		await session.sessionManager.flush();
		const first = session.sessionManager.getSessionFile()!;
		const journalEntries = () =>
			session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === MANAGED_JOURNAL_TYPE);
		expect(journalEntries().length).toBeGreaterThan(0);

		await session.newSession();
		expect(managed.armed).toBe(false);
		expect(managed.bindings.size).toBe(0);
		expect(journalEntries()).toHaveLength(0);

		await session.switchSession(first, { keepModel: true });
		expect(managed.armed).toBe(true);
		expect(managed.bindings.get(cwd)?.digest).toBe("digest-1");
		// Restored from the journal, not confirmed with the policy: row work and phase commits wait for begin_plan_phase.
		expect(managed.restoreProblem(cwd)).toMatch(/begin_plan_phase/);
	});
});
