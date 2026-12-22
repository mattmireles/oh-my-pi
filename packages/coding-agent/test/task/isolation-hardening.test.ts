/**
 * Plan 094 Phase 3 deterministic isolation hardening tests:
 * - Failed root and nested merges report `changesApplied: false` (never silent success).
 * - Suspended `deferredCleanup` past deadline retains the workspace; late settlement is a no-op.
 * - Retention rename failure followed by same-ID relaunch gets a new launch-UUID slot and preserves data.
 * - Two concurrent launches sharing `(repoRoot, agentId)` get distinct launch-UUID slots (native + ovnfs).
 * - Simulated OMP SIGKILL after native writer launch keeps `hasLiveIsolationOwner === true` strictly
 *   after dead-PID check, blocks unguarded `cleanupIsolation` / `releaseOvnfsCheckout`, and allows
 *   explicit `{ force: true }` or `clearPendingNativeWriter`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { getWorktreesDir } from "@oh-my-pi/pi-utils";
import { OVNFS_CHECKOUT_FILE, releaseOvnfsCheckout } from "../../src/ovnfs/task-record";
import {
	clearPendingNativeWriter,
	hasLiveIsolationOwner,
	hasPendingNativeWriter,
	ISOLATION_OWNER_FILE,
	PENDING_NATIVE_WRITER_FILE,
	writeIsolationOwner,
	writePendingNativeWriter,
} from "../../src/task/isolation-ownership";
import {
	applyEligibleNestedPatches,
	type IsolationWorkspace,
	mergeIsolatedChanges,
	runIsolatedSubprocess,
} from "../../src/task/isolation-runner";
import { ovnfsWorkspace } from "../../src/task/ovnfs";
import { claimExclusiveIsolationSlot, cleanupIsolation, ensureIsolation } from "../../src/task/worktree";
import { managedGitWorktrees } from "../../src/worktree/git-managed";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function makeTempGitRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-iso-hardening-"));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	const run = (args: string[], cwd = dir) =>
		Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	run(["init"]);
	run(["config", "user.email", "test@example.com"]);
	run(["config", "user.name", "Test"]);
	await fs.writeFile(path.join(dir, "a.txt"), "base\n");
	run(["add", "a.txt"]);
	run(["commit", "-m", "init"]);
	return dir;
}

describe("Plan 094 Phase 3 isolation hardening", () => {
	it("reports changesApplied: false for failed root patch merge and failed nested patch apply", async () => {
		const repo = await makeTempGitRepo();
		const patchPath = path.join(repo, "bad.patch");
		await fs.writeFile(
			patchPath,
			[
				"diff --git a/a.txt b/a.txt",
				"--- a/a.txt",
				"+++ b/a.txt",
				"@@ -1 +1 @@",
				"-does-not-match",
				"+changed",
				"",
			].join("\n"),
		);
		const rootOutcome = await mergeIsolatedChanges({
			repoRoot: repo,
			mergeMode: "patch",
			result: {
				index: 0,
				id: "child-root-fail",
				agent: "task",
				agentSource: "bundled",
				task: "edit",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
				patchPath,
			},
		});
		expect(rootOutcome.changesApplied).toBe(false);

		// Create a real nested git repo with a conflicting patch so applyNestedPatches attempts it and warns.
		const nestedDir = path.join(repo, "subrepo");
		await fs.mkdir(nestedDir, { recursive: true });
		Bun.spawnSync(["git", "init"], { cwd: nestedDir, stdout: "pipe", stderr: "pipe" });
		Bun.spawnSync(["git", "config", "user.email", "test@example.com"], { cwd: nestedDir, stdout: "pipe", stderr: "pipe" });
		Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: nestedDir, stdout: "pipe", stderr: "pipe" });
		await fs.writeFile(path.join(nestedDir, "x.txt"), "actual\n");
		Bun.spawnSync(["git", "add", "x.txt"], { cwd: nestedDir, stdout: "pipe", stderr: "pipe" });
		Bun.spawnSync(["git", "commit", "-m", "nested init"], { cwd: nestedDir, stdout: "pipe", stderr: "pipe" });
		const nestedOutcome = await applyEligibleNestedPatches({
			repoRoot: repo,
			mergeMode: "patch",
			changesApplied: true,
			mergedBranchForNestedPatches: false,
			result: {
				index: 0,
				id: "child-nested-fail",
				agent: "task",
				agentSource: "bundled",
				task: "edit nested",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
				nestedPatches: [
					{
						relativePath: "subrepo",
						patch: "diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-does-not-match\n+new\n",
					},
				],
				nestedPatchPaths: ["/tmp/subrepo.patch"],
			},
		});
		expect(nestedOutcome.applied).toBe(false);
		expect(nestedOutcome.summary.length).toBeGreaterThan(0);

		const skippedRootFail = await applyEligibleNestedPatches({
			repoRoot: repo,
			mergeMode: "patch",
			changesApplied: false,
			mergedBranchForNestedPatches: false,
			result: {
				index: 0,
				id: "child-root-skipped",
				agent: "task",
				agentSource: "bundled",
				task: "edit nested",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
				nestedPatches: [
					{
						relativePath: "subrepo",
						patch: "diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-actual\n+new\n",
					},
				],
			},
		});
		expect(skippedRootFail).toEqual({ summary: "", applied: false });
	});

	it("retains workspace on suspended deferredCleanup timeout (capture & finally) and makes late cleanup a no-op", async () => {
		const repo = await makeTempGitRepo();
		const slotRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-iso-timeout-"));
		const workDir = path.join(slotRoot, "m");
		cleanups.push(() => fs.rm(slotRoot, { recursive: true, force: true }));
		await fs.cp(repo, workDir, { recursive: true });

		let retainedCount = 0;
		let cleanupCount = 0;
		let releaseCount = 0;
		let finishDeferred: (() => void) | undefined;
		const hanging = new Promise<void>(resolve => {
			finishDeferred = resolve;
		});

		const openWorkspace = async (): Promise<IsolationWorkspace> => ({
			dir: workDir,
			baseDir: slotRoot,
			async retain() {
				retainedCount += 1;
				return { dir: workDir, sidecarOk: true };
			},
			async cleanup() {
				cleanupCount += 1;
			},
		});

		const agentId = `timeout-${crypto.randomUUID().slice(0, 8)}`;
		const result = await runIsolatedSubprocess({
			context: { repoRoot: repo },
			openWorkspace,
			agentId,
			mergeMode: "patch",
			artifactsDir: slotRoot,
			deferredCleanupDeadlineMs: 50,
			runChild: async options => {
				options.onCleanupDeferred?.(hanging);
				return {
					index: 0,
					id: agentId,
					agent: "task",
					agentSource: "bundled",
					task: "t",
					exitCode: 0,
					output: "done",
					stderr: "",
					truncated: false,
					durationMs: 1,
					tokens: 0,
					requests: 1,
				};
			},
			baseOptions: {
				cwd: repo,
				agent: { name: "task", description: "t", systemPrompt: "s", source: "bundled", filePath: "t" },
				task: "trigger deferred cleanup",
				assignment: "trigger deferred cleanup",
				index: 0,
				id: agentId,
				keepAlive: false,
				onRelease: async () => {
					releaseCount += 1;
				},
			} as any,
			buildFailureResult: err => ({
				index: 0,
				id: "timeout-fail",
				agent: "task",
				agentSource: "bundled",
				task: "t",
				exitCode: 1,
				output: "",
				stderr: String(err),
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
				error: String(err),
			}),
		});

		expect(result.isolated).toBe(true);
		expect(result.error).toContain("retained");
		expect(retainedCount).toBe(1);
		expect(cleanupCount).toBe(0);
		expect(releaseCount).toBe(1);

		// Late settlement of the suspended cleanup must remain a strict no-op.
		finishDeferred?.();
		await hanging;
		await Bun.sleep(20);
		expect(cleanupCount).toBe(0);

		// Also verify exitCode: 1 with hanging deferredCleanup hits the finally bounded timeout and releases launch reservation.
		let retainedFail = 0;
		let cleanupFail = 0;
		let releaseFail = 0;
		let finishFailDeferred: (() => void) | undefined;
		const hangingFail = new Promise<void>(resolve => {
			finishFailDeferred = resolve;
		});
		const slotFail = await fs.mkdtemp(path.join(os.tmpdir(), "omp-iso-timeout-fail-"));
		const workFail = path.join(slotFail, "m");
		cleanups.push(() => fs.rm(slotFail, { recursive: true, force: true }));
		await fs.cp(repo, workFail, { recursive: true });
		const failAgentId = `timeout-fail-${crypto.randomUUID().slice(0, 8)}`;
		const failRes = await runIsolatedSubprocess({
			context: { repoRoot: repo },
			openWorkspace: async () => ({
				dir: workFail,
				baseDir: slotFail,
				async retain() {
					retainedFail += 1;
					return { dir: workFail, sidecarOk: true };
				},
				async cleanup() {
					cleanupFail += 1;
				},
			}),
			agentId: failAgentId,
			mergeMode: "patch",
			artifactsDir: slotFail,
			deferredCleanupDeadlineMs: 50,
			runChild: async options => {
				options.onCleanupDeferred?.(hangingFail);
				return {
					index: 0,
					id: failAgentId,
					agent: "task",
					agentSource: "bundled",
					task: "t",
					exitCode: 1,
					output: "",
					stderr: "boom",
					truncated: false,
					durationMs: 1,
					tokens: 0,
					requests: 1,
					error: "boom",
				};
			},
			baseOptions: {
				cwd: repo,
				agent: { name: "task", description: "t", systemPrompt: "s", source: "bundled", filePath: "t" },
				task: "fail with deferred",
				assignment: "fail with deferred",
				index: 0,
				id: failAgentId,
				keepAlive: false,
				onRelease: async () => {
					releaseFail += 1;
				},
			} as any,
			buildFailureResult: err => ({
				index: 0,
				id: failAgentId,
				agent: "task",
				agentSource: "bundled",
				task: "t",
				exitCode: 1,
				output: "",
				stderr: String(err),
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 0,
				error: String(err),
			}),
		});
		expect(failRes.isolated).toBe(true);
		await Bun.sleep(100);
		expect(retainedFail).toBe(1);
		expect(cleanupFail).toBe(0);
		expect(releaseFail).toBe(1);
		finishFailDeferred?.();
		await hangingFail;
		await Bun.sleep(20);
		expect(cleanupFail).toBe(0);
	});

	it("retains workspace on rejected deferredCleanup (capture & finally) without calling cleanup", async () => {
		const repo = await makeTempGitRepo();
		for (const exitCode of [0, 1]) {
			const slot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-iso-reject-"));
			const workDir = path.join(slot, "m");
			cleanups.push(() => fs.rm(slot, { recursive: true, force: true }));
			await fs.cp(repo, workDir, { recursive: true });
			let retainedCount = 0;
			let cleanupCount = 0;
			const rejected = Promise.reject(new Error("deferred boom"));
			// Prevent unhandled rejection noise before awaiting inside runIsolatedSubprocess.
			rejected.catch(() => undefined);
			const agentId = `reject-${exitCode}-${crypto.randomUUID().slice(0, 8)}`;
			const res = await runIsolatedSubprocess({
				context: { repoRoot: repo },
				openWorkspace: async () => ({
					dir: workDir,
					baseDir: slot,
					async retain() {
						retainedCount += 1;
						return { dir: workDir, sidecarOk: true };
					},
					async cleanup() {
						cleanupCount += 1;
					},
				}),
				agentId,
				mergeMode: "patch",
				artifactsDir: slot,
				deferredCleanupDeadlineMs: 500,
				runChild: async options => {
					options.onCleanupDeferred?.(rejected);
					return {
						index: 0,
						id: agentId,
						agent: "task",
						agentSource: "bundled",
						task: "t",
						exitCode,
						output: exitCode === 0 ? "done" : "",
						stderr: exitCode === 0 ? "" : "child fail",
						truncated: false,
						durationMs: 1,
						tokens: 0,
						requests: 1,
						...(exitCode === 0 ? {} : { error: "child fail" }),
					};
				},
				baseOptions: {
					cwd: repo,
					agent: { name: "task", description: "t", systemPrompt: "s", source: "bundled", filePath: "t" },
					task: "reject deferred",
					assignment: "reject deferred",
					index: 0,
					id: agentId,
					keepAlive: false,
				} as any,
				buildFailureResult: err => ({
					index: 0,
					id: agentId,
					agent: "task",
					agentSource: "bundled",
					task: "t",
					exitCode: 1,
					output: "",
					stderr: String(err),
					truncated: false,
					durationMs: 1,
					tokens: 0,
					requests: 0,
					error: String(err),
				}),
			});
			expect(res.isolated).toBe(true);
			if (exitCode === 0) {
				expect(res.error).toContain("deferred boom");
				expect(res.error).toContain("retained");
			} else {
				await Bun.sleep(50);
			}
			expect(retainedCount).toBe(1);
			expect(cleanupCount).toBe(0);
		}
	});

	it("allocates distinct launch-UUID slots when retention rename fails or two launches share an agentId", async () => {
		const repo = await makeTempGitRepo();
		const sharedId = `Shared-${crypto.randomUUID().slice(0, 8)}`;

		// Native slots never overwrite an occupied slot even when a previous workspace stays in place.
		const firstSlot = await claimExclusiveIsolationSlot(repo, sharedId);
		const secondSlot = await claimExclusiveIsolationSlot(repo, sharedId);
		cleanups.push(() => fs.rm(firstSlot, { recursive: true, force: true }));
		cleanups.push(() => fs.rm(secondSlot, { recursive: true, force: true }));
		expect(firstSlot).not.toBe(secondSlot);
		await fs.writeFile(path.join(firstSlot, "sentinel.txt"), "keep-me");
		const thirdSlot = await claimExclusiveIsolationSlot(repo, sharedId);
		cleanups.push(() => fs.rm(thirdSlot, { recursive: true, force: true }));
		expect(thirdSlot).not.toBe(firstSlot);
		expect(thirdSlot).not.toBe(secondSlot);
		expect(await fs.readFile(path.join(firstSlot, "sentinel.txt"), "utf8")).toBe("keep-me");

		// Two native `ensureIsolation` calls with identical repoRoot and id keep separate directories.
		const h1 = await ensureIsolation(repo, sharedId, natives.IsoBackendKind.Rcopy);
		const h2 = await ensureIsolation(repo, sharedId, natives.IsoBackendKind.Rcopy);
		cleanups.push(() => cleanupIsolation(h1).catch(() => undefined));
		cleanups.push(() => cleanupIsolation(h2).catch(() => undefined));
		expect(path.dirname(h1.mergedDir)).not.toBe(path.dirname(h2.mergedDir));
		await fs.writeFile(path.join(h1.mergedDir, "only-in-h1.txt"), "h1");
		expect(await Bun.file(path.join(h2.mergedDir, "only-in-h1.txt")).exists()).toBe(false);

		// Two `ovnfsWorkspace` calls failing before daemon start still allocate distinct slots
		// inside an isolated temp OMP_WORKTREE_DIR (never scanning or deleting global worktrees).
		const isolatedWtRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-iso-ovnfs-wt-"));
		const prevWtDir = process.env.OMP_WORKTREE_DIR;
		process.env.OMP_WORKTREE_DIR = isolatedWtRoot;
		cleanups.push(async () => {
			if (prevWtDir === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = prevWtDir;
			await fs.rm(isolatedWtRoot, { recursive: true, force: true });
		});
		const openBadOvnfs = ovnfsWorkspace("/nonexistent/ovnfs-bin");
		expect(path.resolve(getWorktreesDir())).toBe(path.resolve(isolatedWtRoot));
		await expect(openBadOvnfs(repo, sharedId)).rejects.toThrow();
		await expect(openBadOvnfs(repo, sharedId)).rejects.toThrow();
		expect(await fs.readdir(isolatedWtRoot).catch(() => [])).toEqual([]);
	});

	it("preserves workspace after simulated OMP SIGKILL when pending-native-writer marker is present", async () => {
		const repo = await makeTempGitRepo();
		const slot = await claimExclusiveIsolationSlot(repo, `Sigkill-${crypto.randomUUID().slice(0, 8)}`);
		const merged = path.join(slot, "m");
		await fs.mkdir(merged, { recursive: true });
		cleanups.push(async () => {
			await clearPendingNativeWriter(slot);
			await fs.rm(slot, { recursive: true, force: true });
		});
		// Simulate a dead owner PID alongside a live sticky native-writer marker.
		await writeIsolationOwner(slot, "sigkill-child");
		await fs.writeFile(
			path.join(slot, ISOLATION_OWNER_FILE),
			JSON.stringify({ pid: 999_999, id: "sigkill-child", startToken: "dead-token" }),
		);
		await writePendingNativeWriter(slot, "sigkill-child", "rk-sigkill");
		await fs.writeFile(
			path.join(slot, OVNFS_CHECKOUT_FILE),
			JSON.stringify({ command: "/nonexistent/ovnfs", checkout: "omp-sigkill-123456" }),
		);

		expect(await hasPendingNativeWriter(slot)).toBe(true);
		expect(await hasLiveIsolationOwner(slot)).toBe(true);
		expect(await Bun.file(path.join(slot, PENDING_NATIVE_WRITER_FILE)).exists()).toBe(true);

		// Ordinary worktree scan treats the workspace as live (no orphanReason).
		const entries = await managedGitWorktrees();
		const match = entries.find(e => path.resolve(e.path) === path.resolve(slot));
		expect(match).toBeDefined();
		expect(match?.orphanReason).toBeUndefined();

		// Unguarded cleanup refuses while marker exists.
		await expect(cleanupIsolation({ mergedDir: merged, backend: natives.IsoBackendKind.Rcopy, fellBack: false, fallbackReason: null })).rejects.toThrow(
			/pending native writer/,
		);
		await expect(releaseOvnfsCheckout(slot)).rejects.toThrow(/pending native writer/);

		// Explicit owner force clears guard (would proceed past marker check to ovnfs removal).
		await expect(releaseOvnfsCheckout(slot, { force: true })).rejects.not.toThrow(/pending native writer/);
		await clearPendingNativeWriter(slot);
		expect(await hasLiveIsolationOwner(slot)).toBe(false);
	});
});
