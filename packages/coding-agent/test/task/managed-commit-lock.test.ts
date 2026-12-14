/**
 * Plan 079 Phase 4 audit fixes (§3): consuming a phase is exclusive across calls, roots and processes on
 * one worktree; the intent is confirmed on disk before Git is touched and the consumption before it is
 * acknowledged; and reconciliation accepts only the commit that sits on the intended base and changes
 * exactly the intended paths. Every case runs on a real temp git repository.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as apply from "@oh-my-pi/pi-coding-agent/commit/selective/apply";
import { armManagedRootForSkill } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { acquireWorktreeCommitLock, managedCommitLimits } from "@oh-my-pi/pi-coding-agent/task/managed/worktree-lock";
import { cleanupTempDirs, git } from "../helpers/tcodingagen38";
import { memoryStore, setupPhaseRepo } from "./managed-phase-fixture";

const defaultLimits = { ...managedCommitLimits };
const TRAILER = "Model-Route: claude-sonnet-5-5 effort=medium";

afterEach(async () => {
	vi.restoreAllMocks();
	Object.assign(managedCommitLimits, defaultLimits);
	await cleanupTempDirs();
});

async function boundWorktree() {
	const w = await setupPhaseRepo();
	const store = memoryStore();
	const managed = w.open(store);
	armManagedRootForSkill(managed, "execute-plan");
	const binding = await w.bind(managed);
	w.verify(managed, binding, [1]);
	return { w, store, managed, binding };
}

const closedIntents = (entries: unknown[]) =>
	entries.filter(entry => (entry as { data?: { k?: string } }).data?.k === "intent-closed");

describe("one commit consumes a phase, exclusively on the worktree", () => {
	it("a second call arriving after the first opened its intent, before Git wrote, waits and never closes it", async () => {
		const { w, store, managed, binding } = await boundWorktree();
		const first = await w.draftId();
		const second = await w.draftId();
		const before = await w.commitCount();
		const real = apply.commitSelection;
		const intentOpen = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		vi.spyOn(apply, "commitSelection").mockImplementation(async (...args) => {
			intentOpen.resolve();
			await proceed.promise;
			return real(...args);
		});
		const one = w.call({ action: "commit", draft: first, subject: "feat: racer one" }, "one");
		await intentOpen.promise;
		expect(managed.journal.pendingIntent(binding)).toBeDefined();

		const two = w.call({ action: "commit", draft: second, subject: "feat: racer two" }, "two");
		const settled = Promise.race([
			two.then(
				() => "settled",
				() => "settled",
			),
			Bun.sleep(400).then(() => "waiting"),
		]);
		// While the first is between its intent and Git, the second is held back: the intent stays pending.
		expect(await settled).toBe("waiting");
		expect(managed.journal.pendingIntent(binding)).toBeDefined();
		expect(closedIntents(store.entries)).toHaveLength(0);

		proceed.resolve();
		await one;
		await expect(two).rejects.toThrow(/already consumed/);
		expect(await w.commitCount()).toBe(before + 1);
		expect(closedIntents(store.entries)).toHaveLength(1);
		w.detach();
	});

	it("refuses, bounded, while another holder keeps the worktree lock, and touches nothing", async () => {
		const { w, store, managed, binding } = await boundWorktree();
		managedCommitLimits.lockRetries = 3;
		managedCommitLimits.lockRetryDelayMs = 20;
		const lock = await acquireWorktreeCommitLock(w.gitDir);
		const id = await w.draftId();
		const head = await w.head();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/commit lock/);
		expect(await w.head()).toBe(head);
		expect(managed.journal.pendingIntent(binding)).toBeUndefined();
		expect(store.entries.filter(entry => (entry as { data?: { k?: string } }).data?.k === "intent")).toHaveLength(0);
		lock.release();
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
		expect(await w.head()).not.toBe(head);
		w.detach();
	});

	it("excludes another process, and only a dead owner's lock is ever stale", async () => {
		const { w } = await boundWorktree();
		managedCommitLimits.lockRetries = 3;
		managedCommitLimits.lockRetryDelayMs = 20;
		const holder = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "../fixtures/managed-lock-holder.ts"), w.gitDir],
			{ stdout: "pipe", stderr: "inherit", stdin: "ignore" },
		);
		try {
			const reader = holder.stdout.getReader();
			const { value } = await reader.read();
			expect(new TextDecoder().decode(value)).toContain("locked");
			const id = await w.draftId();
			const head = await w.head();
			await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/commit lock/);
			expect(await w.head()).toBe(head);

			// The owner dies without releasing anything: its lock is gone with it.
			holder.kill("SIGKILL");
			await holder.exited;
			await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
			expect(await w.head()).not.toBe(head);
		} finally {
			holder.kill("SIGKILL");
		}
		w.detach();
	});
});

describe("the journal confirms persistence before Git and before consumption is acknowledged", () => {
	it("a latched write error refuses the commit before Git is touched", async () => {
		const { w, store, managed, binding } = await boundWorktree();
		const id = await w.draftId();
		const head = await w.head();
		const commit = vi.spyOn(apply, "commitSelection");
		store.failFlush = new Error("disk full");
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/disk full/);
		expect(commit).not.toHaveBeenCalled();
		expect(await w.head()).toBe(head);
		// Nothing was written to Git, so the rows stay spendable once the store recovers.
		expect(managed.journal.pendingIntent(binding)).toBeUndefined();
		store.failFlush = undefined;
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
		expect(await w.head()).not.toBe(head);
		w.detach();
	});

	it("a commit Git wrote but the journal could not record is not acknowledged, and its phase stays consumed", async () => {
		const { w, store, managed, binding } = await boundWorktree();
		const id = await w.draftId();
		const real = apply.commitSelection;
		vi.spyOn(apply, "commitSelection").mockImplementation(async (...args) => {
			const outcome = await real(...args);
			store.failFlush = new Error("disk full");
			return outcome;
		});
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(
			/written to Git but the session journal could not record it/,
		);
		expect(managed.journal.consumedBy(binding)).toBe(await w.head());
		expect(managed.bindings.has(w.root)).toBe(false);
		w.detach();
	});
});

describe("reconciliation proves only the commit on the intended base with exactly the intended paths", () => {
	/** An interrupted commit: Git wrote `write()`'s commit, then the call died. */
	async function interrupted(write: (w: Awaited<ReturnType<typeof setupPhaseRepo>>) => Promise<void>) {
		const { w, managed, binding } = await boundWorktree();
		const id = await w.draftId();
		vi.spyOn(apply, "commitSelection").mockImplementation(async () => {
			await write(w);
			throw new Error("process interrupted");
		});
		const result = await w.call({ action: "commit", draft: id, subject: "feat: phase 3" }).then(
			() => "committed",
			error => String(error),
		);
		vi.restoreAllMocks();
		return { w, managed, binding, result };
	}

	const commitMessage = ["-m", "feat: phase 3", "-m", TRAILER];

	it("recognizes a commit directly on the base that changes exactly the selected paths", async () => {
		const { w, managed, binding, result } = await interrupted(async w => {
			await git(w.root, ["add", "a.ts"]);
			await git(w.root, ["commit", "-q", ...commitMessage]);
		});
		// The lost return is recovered from Git: the call completes with the commit that landed.
		expect(result).toBe("committed");
		expect(managed.journal.consumedBy(binding)).toBe(await w.head());
		w.detach();
	});

	it("an extra changed path makes the commit ambiguous, even when the selected path matches", async () => {
		const { w, managed, binding, result } = await interrupted(async w => {
			await Bun.write(path.join(w.root, "extra.txt"), "not selected\n");
			await git(w.root, ["add", "a.ts", "extra.txt"]);
			await git(w.root, ["commit", "-q", ...commitMessage]);
		});
		expect(result).toMatch(/cannot be proven/);
		expect(managed.journal.consumedBy(binding)).toBeUndefined();
		w.detach();
	});

	it("a matching commit above another commit is not on the intended base", async () => {
		const { w, managed, binding, result } = await interrupted(async w => {
			await Bun.write(path.join(w.root, "other.txt"), "x\n");
			await git(w.root, ["add", "other.txt"]);
			await git(w.root, ["commit", "-q", "-m", "unrelated"]);
			await git(w.root, ["add", "a.ts"]);
			await git(w.root, ["commit", "-q", ...commitMessage]);
		});
		expect(result).toMatch(/cannot be proven/);
		expect(managed.journal.consumedBy(binding)).toBeUndefined();
		w.detach();
	});
});
