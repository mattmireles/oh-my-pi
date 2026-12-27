/** Plan 098 Phase 3: external ACP file-change journaling, strict turn correlation, symlink & mode safety, shell gaps. */
import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	fileChanges,
	fileChangesWithGaps,
	revertFileChanges,
	revertHooks,
	shellGaps,
} from "@oh-my-pi/pi-coding-agent/commit/selective/file-history";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createShardHome, ShardClient } from "../helpers/shard-harness";

const checkoutEnv = process.env.BORG_POLICY_CHECKOUT;
const cleanups: Array<() => void | Promise<unknown>> = [];

afterEach(async () => {
	revertHooks.beforeWrite = undefined;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeTempJournal() {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-ext-file-changes-"));
	cleanups.push(() => removeWithRetries(root));
	const repo = path.join(root, "repo");
	const outside = path.join(root, "outside");
	await fsp.mkdir(repo, { recursive: true });
	await fsp.mkdir(outside, { recursive: true });
	const realRepo = await fsp.realpath(repo);
	const journal = new ChangeJournal(path.join(root, "artifacts"));
	return { root, repo: realRepo, outside, journal };
}

function makeExecutionWorker() {
	const home = createShardHome(
		"http://127.0.0.1:1",
		["task:", '  perCallModel: "on"', "  structured: false", "  batch: false", "advisor:", "  enabled: false"].join(
			"\n",
		),
	);
	cleanups.push(home.cleanup);
	const runtime = path.join(home.home, ".borg", "omp");
	const chatId = crypto.randomUUID();
	const sessionDir = path.join(runtime, "sessions", chatId, "managed");
	fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
	const overlay = path.join(runtime, "board.json");
	fs.writeFileSync(
		overlay,
		JSON.stringify({
			version: 2,
			tasks: [
				{ id: "software-engineering", tiers: { B: ["anthropic/claude-sonnet-5-5"] } },
				{ id: "reviews", boardRevision: "plan-088", tiers: { B: ["anthropic/claude-sonnet-5-5"] } },
			],
		}),
	);
	const policy = checkoutEnv
		? [
				path.join(checkoutEnv, "apps/cli/bin/borg"),
				"model",
				"policy",
				"--catalog",
				path.join(checkoutEnv, "apps/cli/tests/fixtures/model-preferences.json"),
				"--overlay",
				overlay,
				"--store",
				path.join(runtime, "routing.sqlite"),
				"--protocol",
				"2",
			]
		: ["/usr/bin/false", "--protocol", "2"];
	const generation = crypto.randomUUID();
	const nativeSessionId = crypto.randomUUID();
	const index = path.join(runtime, "sessions.json");
	const launchDir = fs.realpathSync(home.launchDir);

	const start = async () => {
		const client = new ShardClient(home, {
			mode: "rpc-ui",
			extraArgs: [
				"--no-lsp",
				"--no-extensions",
				"--no-skills",
				"--no-context-files",
				"--managed-tasks",
				"2",
				"--subagent-policy",
				JSON.stringify(policy),
				"--session-dir",
				sessionDir,
			],
		});
		cleanups.push(() => (client.proc.exitCode === null ? client.stop() : undefined));
		const ready = await client.waitFor(frame => frame.type === "ready");
		const root = ready.sessionId as string;
		const sessionFile = ready.sessionFile as string;
		await client.request({ type: "get_state" });
		const row = {
			id: chatId,
			cwd: pathToFileURL(launchDir).href,
			harnessId: "acp:antigravity",
			acpSessionId: nativeSessionId,
			managedExecution: { origin: "antigravity", generation, nativeSessionId, root, sessionFile },
		};
		const publish = (...rows: object[]) => fs.writeFileSync(index, JSON.stringify(rows), { mode: 0o600 });
		publish(row);
		return { client, launchDir, row, publish };
	};
	return { home, start };
}

describe("external ACP file-change history", () => {
	it("correlates external records strictly by turnId and checkout, never timestamp windows", async () => {
		const { repo, journal } = await makeTempJournal();
		const otherCheckout = `${repo}-other`;
		const f1 = path.join(repo, "turn1.txt");
		const f2 = path.join(repo, "turn2.txt");
		const f3 = path.join(repo, "internal.txt");
		const now = 1_700_000_000_000;

		await fsp.writeFile(f1, "t1-after\n");
		await fsp.writeFile(f2, "t2-after\n");
		await fsp.writeFile(f3, "int-after\n");

		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: f1,
			before: "t1-before\n",
			after: "t1-after\n",
			checkout: repo,
			turnId: "turn-1",
			callId: "call_1",
			diffIndex: 0,
			at: now + 10,
		});
		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: f2,
			before: "t2-before\n",
			after: "t2-after\n",
			checkout: repo,
			turnId: "turn-2",
			callId: "call_2",
			diffIndex: 0,
			at: now + 11,
		});
		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: f1,
			before: "other-before\n",
			after: "other-after\n",
			checkout: otherCheckout,
			turnId: "turn-1",
			callId: "call_other",
			diffIndex: 0,
			at: now + 12,
		});
		journal.recordChange({
			agent: "Main",
			tool: "edit",
			path: f3,
			before: "int-before\n",
			after: "int-after\n",
			at: now + 13,
		});
		await journal.flush();

		// Timestamp-only window must never match external ACP records, only internal ones.
		const tsOnly = await fileChanges(journal, { sinceMs: now, untilMs: now + 1000 });
		expect(tsOnly.map(c => path.basename(c.path))).toEqual(["internal.txt"]);

		// Exact turnId + checkout returns only turn-1 in repo (not turn-2 even at adjacent ms, not otherCheckout).
		const turn1 = await fileChanges(journal, {
			sinceMs: now + 999_999, // deliberately outside timestamp
			untilMs: now + 1_000_000,
			turnId: "turn-1",
			checkout: repo,
		});
		expect(turn1.map(c => [path.basename(c.path), c.before === undefined])).toEqual([["turn1.txt", true]]);

		const multi = await fileChanges(journal, {
			sinceMs: Number.MAX_SAFE_INTEGER,
			turnIds: ["turn-1", "turn-2"],
			checkout: repo,
		});
		expect(multi.map(c => path.basename(c.path)).sort()).toEqual(["turn1.txt", "turn2.txt"]);
	});

	it("preserves original executable mode 0o755 across revert even under restrictive umask", async () => {
		const { repo, journal } = await makeTempJournal();
		const script = path.join(repo, "run.sh");
		await fsp.writeFile(script, "#!/bin/sh\necho old\n", { mode: 0o755 });
		await fsp.chmod(script, 0o755);
		await fsp.writeFile(script, "#!/bin/sh\necho new\n", { mode: 0o644 });
		await fsp.chmod(script, 0o644);

		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: script,
			before: "#!/bin/sh\necho old\n",
			after: "#!/bin/sh\necho new\n",
			checkout: repo,
			turnId: "turn-exec",
			callId: "call_exec",
			diffIndex: 0,
			mode: 0o755,
		});
		await journal.flush();

		const prevUmask = process.umask(0o077);
		try {
			const res = await revertFileChanges(journal, { sinceMs: 0, turnId: "turn-exec", checkout: repo });
			expect(res.restored).toEqual([script]);
			expect(res.skipped).toEqual([]);
		} finally {
			process.umask(prevUmask);
		}
		expect(await fsp.readFile(script, "utf8")).toBe("#!/bin/sh\necho old\n");
		const stat = await fsp.lstat(script);
		expect(stat.mode & 0o777).toBe(0o755);
	});

	it("refuses symlink files, symlink parent directories, and mid-revert symlink swaps without throwing", async () => {
		const { repo, outside, journal } = await makeTempJournal();
		const secret = path.join(outside, "secret.txt");
		await fsp.writeFile(secret, "do-not-touch\n");

		const leafLink = path.join(repo, "leaf.txt");
		await fsp.symlink(secret, leafLink);

		const parentLink = path.join(repo, "linked-dir");
		await fsp.symlink(outside, parentLink);
		const throughParent = path.join(parentLink, "secret.txt");

		const swapFile = path.join(repo, "swap.txt");
		await fsp.writeFile(swapFile, "after\n");

		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: leafLink,
			before: "before\n",
			after: "do-not-touch\n",
			checkout: repo,
			turnId: "t-sym",
			callId: "c1",
		});
		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: throughParent,
			before: "before\n",
			after: "do-not-touch\n",
			checkout: repo,
			turnId: "t-sym",
			callId: "c2",
		});
		journal.recordChange({
			agent: "Main",
			tool: "acp-edit",
			source: "external-acp",
			path: swapFile,
			before: "before\n",
			after: "after\n",
			checkout: repo,
			turnId: "t-sym",
			callId: "c3",
		});
		await journal.flush();

		revertHooks.beforeWrite = async target => {
			if (target === swapFile) {
				await fsp.unlink(swapFile);
				await fsp.symlink(secret, swapFile);
			}
		};

		const res = await revertFileChanges(journal, { sinceMs: 0, turnId: "t-sym", checkout: repo });
		expect(res.restored).toEqual([]);
		expect(res.skipped).toHaveLength(3);
		for (const item of res.skipped) {
			expect(item.reason).toBe("Path is a symlink; Borg will not modify or follow symlinks.");
		}
		expect(await fsp.readFile(secret, "utf8")).toBe("do-not-touch\n");
	});

	it("surfaces shell gaps as non-undoable with deletion-absence disclosure", async () => {
		const { repo, journal } = await makeTempJournal();
		journal.recordShellGap({
			agent: "Main",
			tool: "run_command",
			checkout: repo,
			turnId: "turn-gap",
			callId: "call_sh_1",
			summary: "rm -f obsolete.txt && echo hi > gen.txt",
			at: 1_700_000_000_500,
		});
		await journal.flush();

		const gapsOnly = await shellGaps(journal, { sinceMs: 0, turnId: "turn-gap", checkout: repo });
		expect(gapsOnly).toHaveLength(1);
		expect(gapsOnly[0]?.tool).toBe("run_command");
		expect(gapsOnly[0]?.reason).toContain("deletions may be missing");

		const combined = await fileChangesWithGaps(journal, { sinceMs: 0, turnId: "turn-gap", checkout: repo });
		expect(combined.changes).toEqual([]);
		expect(combined.gaps).toHaveLength(1);

		const reverted = await revertFileChanges(journal, { sinceMs: 0, turnId: "turn-gap", checkout: repo });
		expect(reverted.restored).toEqual([]);
		expect(reverted.gaps).toHaveLength(1);
		expect(reverted.skipped).toHaveLength(1);
		expect(reverted.skipped[0]?.path).toBe("(shell: run_command)");
		expect(reverted.skipped[0]?.reason).toContain("cannot be undone");
		expect(reverted.skipped[0]?.reason).toContain("deletions may be missing");
	});

	it("gates import_external_file_changes, get_file_changes, and revert_file_changes on execution-only roots", async () => {
		const { start } = makeExecutionWorker();
		const { client, launchDir, publish } = await start();

		// Prepare files inside and outside the checkout.
		const goodFile = path.join(launchDir, "good.sh");
		const createdFile = path.join(launchDir, "created.txt");
		const existingTracked = path.join(launchDir, "tracked.txt");
		const partialFile = path.join(launchDir, "partial.txt");
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ext-outside-"));
		cleanups.push(() => removeWithRetries(outsideDir));
		const outsideFile = path.join(outsideDir, "escape.txt");
		fs.writeFileSync(outsideFile, "outside\n");

		fs.writeFileSync(goodFile, "#!/bin/sh\necho v2\n");
		fs.chmodSync(goodFile, 0o755);
		fs.writeFileSync(createdFile, "brand new\n");
		fs.writeFileSync(existingTracked, "v2\n");
		fs.writeFileSync(partialFile, "line1\nmiddle\nline3\n");

		const leafLink = path.join(launchDir, "leaf-link.txt");
		fs.symlinkSync(outsideFile, leafLink);
		const dirLink = path.join(launchDir, "dir-link");
		fs.symlinkSync(outsideDir, dirLink);

		// First import seeds tracked.txt with a non-null journal tip.
		const seed = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-a",
			diffs: [
				{
					callId: "call_seed",
					diffIndex: 0,
					status: "completed",
					isReplay: false,
					path: existingTracked,
					oldText: "v1\n",
					newText: "v2\n",
				},
			],
		});
		expect(seed.success).toBe(true);
		expect(seed.data).toMatchObject({ imported: 1, skippedDuplicates: 0, gapsRecorded: 0, rejected: [] });

		// Batch testing accepts, dedup, and every rejection rule.
		const batch = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-b",
			diffs: [
				{
					callId: "call_good",
					diffIndex: 0,
					status: "completed",
					isReplay: false,
					path: goodFile,
					oldText: "#!/bin/sh\necho v1\n",
					newText: "#!/bin/sh\necho v2\n",
				},
				// Duplicate in same batch.
				{
					callId: "call_good",
					diffIndex: 0,
					status: "completed",
					isReplay: false,
					path: goodFile,
					oldText: "#!/bin/sh\necho v1\n",
					newText: "#!/bin/sh\necho v2\n",
				},
				{
					callId: "call_create",
					diffIndex: 0,
					status: "completed",
					path: createdFile,
					oldText: null,
					newText: "brand new\n",
				},
				{
					callId: "call_proposed",
					status: "in_progress",
					path: goodFile,
					oldText: "a",
					newText: "b",
				},
				{
					callId: "call_failed",
					status: "failed",
					path: goodFile,
					oldText: "a",
					newText: "b",
				},
				{
					callId: "call_cancelled",
					status: "cancelled",
					path: goodFile,
					oldText: "a",
					newText: "b",
				},
				{
					callId: "call_replay",
					status: "completed",
					isReplay: true,
					path: goodFile,
					oldText: "a",
					newText: "b",
				},
				{
					callId: "call_sym_leaf",
					status: "completed",
					path: leafLink,
					oldText: "old\n",
					newText: "outside\n",
				},
				{
					callId: "call_sym_dir",
					status: "completed",
					path: path.join(dirLink, "escape.txt"),
					oldText: "old\n",
					newText: "outside\n",
				},
				{
					callId: "call_escape",
					status: "completed",
					path: outsideFile,
					oldText: "old\n",
					newText: "outside\n",
				},
				{
					callId: "call_not_whole",
					status: "completed",
					wholeFile: false,
					path: goodFile,
					oldText: "a",
					newText: "b",
				},
				{
					callId: "call_hunk_hdr",
					status: "completed",
					path: goodFile,
					oldText: "@@ -1,1 +1,1 @@\n-old\n+new\n",
					newText: "new\n",
				},
				{
					callId: "call_git_diff",
					status: "completed",
					path: goodFile,
					oldText: "old\n",
					newText: "diff --git a/x b/x\n",
				},
				{
					callId: "call_fake_create",
					status: "completed",
					path: existingTracked,
					oldText: null,
					newText: "v2\n",
				},
				{
					callId: "call_partial_disk",
					status: "completed",
					path: partialFile,
					oldText: "old\n",
					newText: "middle",
				},
			],
			shellGaps: [
				{
					callId: "sh_live",
					status: "completed",
					isReplay: false,
					tool: "run_command",
					summary: "rm -f tmp.txt",
				},
				{
					callId: "sh_live",
					status: "completed",
					tool: "run_command",
					summary: "duplicate",
				},
				{
					callId: "sh_replay",
					status: "completed",
					isReplay: true,
					tool: "run_command",
				},
				{
					callId: "sh_pending",
					status: "in_progress",
					tool: "run_command",
				},
			],
		});
		expect(batch.success).toBe(true);
		const data = batch.data as {
			imported: number;
			skippedDuplicates: number;
			gapsRecorded: number;
			rejected: Array<{ callId: string; reason: string }>;
		};
		expect(data.imported).toBe(2);
		expect(data.skippedDuplicates).toBe(2); // 1 diff dup + 1 shellGap dup
		const expectedRejectedGapIds = [
			"call_escape#rejected-0",
			"call_fake_create#rejected-0",
			"call_git_diff#rejected-0",
			"call_hunk_hdr#rejected-0",
			"call_not_whole#rejected-0",
			"call_partial_disk#rejected-0",
			"call_sym_dir#rejected-0",
			"call_sym_leaf#rejected-0",
		];
		expect(data.gapsRecorded).toBe(1 + expectedRejectedGapIds.length);
		expect(data.rejected.map(r => r.callId).sort()).toEqual([
			"call_cancelled",
			"call_escape",
			"call_failed",
			"call_fake_create",
			"call_git_diff",
			"call_hunk_hdr",
			"call_not_whole",
			"call_partial_disk",
			"call_proposed",
			"call_replay",
			"call_sym_dir",
			"call_sym_leaf",
			"sh_pending",
			"sh_replay",
		]);

		// Re-sending the same accepted items is idempotent.
		const replay = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-b",
			diffs: [
				{
					callId: "call_good",
					diffIndex: 0,
					status: "completed",
					path: goodFile,
					oldText: "#!/bin/sh\necho v1\n",
					newText: "#!/bin/sh\necho v2\n",
				},
			],
			shellGaps: [{ callId: "sh_live", status: "completed", tool: "run_command" }],
		});
		expect(replay.success).toBe(true);
		expect(replay.data).toMatchObject({ imported: 0, skippedDuplicates: 2, gapsRecorded: 0, rejected: [] });

		// Wrong checkout rejected.
		const wrongCheckout = await client.request({
			type: "get_file_changes",
			sinceMs: 0,
			turnId: "turn-b",
			checkout: outsideDir,
		});
		expect(wrongCheckout.success).toBe(false);

		// get_file_changes matches strictly turn-b and includes the shell gap.
		const listed = await client.request({
			type: "get_file_changes",
			sinceMs: 0,
			turnId: "turn-b",
			checkout: launchDir,
		});
		expect(listed.success).toBe(true);
		const listedData = listed.data as {
			changes: Array<{ path: string; status: string; undoable: boolean }>;
			gaps?: Array<{ callId: string; reason: string }>;
		};
		expect(listedData.changes.map(c => [path.basename(c.path), c.status, c.undoable]).sort()).toEqual([
			["created.txt", "created", true],
			["good.sh", "modified", true],
		]);
		expect(listedData.gaps?.map(g => g.callId).sort()).toEqual([...expectedRejectedGapIds, "sh_live"].sort());

		// Peer edit prevents revert on created.txt; good.sh reverts with 0o755 intact; shell gap is skipped honestly.
		fs.writeFileSync(createdFile, "peer edited\n");
		const reverted = await client.request({
			type: "revert_file_changes",
			sinceMs: 0,
			turnId: "turn-b",
			checkout: launchDir,
		});
		expect(reverted.success).toBe(true);
		const revData = reverted.data as {
			restored: string[];
			skipped: Array<{ path: string; reason: string }>;
			gaps?: Array<{ callId: string }>;
		};
		expect(revData.restored).toEqual([goodFile]);
		expect(fs.readFileSync(goodFile, "utf8")).toBe("#!/bin/sh\necho v1\n");
		expect(fs.lstatSync(goodFile).mode & 0o777).toBe(0o755);
		expect(fs.readFileSync(createdFile, "utf8")).toBe("peer edited\n");
		expect(fs.readFileSync(existingTracked, "utf8")).toBe("v2\n"); // turn-a untouched
		expect(revData.gaps?.map(g => g.callId).sort()).toEqual([...expectedRejectedGapIds, "sh_live"].sort());
		expect(revData.skipped.some(s => s.path === createdFile)).toBe(true);
		expect(revData.skipped.some(s => s.path === "(shell: run_command)")).toBe(true);
		expect(revData.skipped.some(s => s.path === "(shell: acp-edit)")).toBe(true);

		// External edit between turns (e.g. another agent, git merge, or owner edit): ChangeJournal records a gap
		// and advances the tip so the new turn can undo cleanly without clobbering the external edit, while
		// multi-turn undo across the gap is still refused by file-history continuity checks.
		fs.writeFileSync(existingTracked, "v3-after-external\n");
		const afterExternalEdit = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-after-external",
			diffs: [
				{
					callId: "call_after_external",
					diffIndex: 0,
					status: "completed",
					path: existingTracked,
					oldText: "external-v2b\n",
					newText: "v3-after-external\n",
				},
			],
		});
		expect(afterExternalEdit.success).toBe(true);
		expect(afterExternalEdit.data).toMatchObject({ imported: 1, gapsRecorded: 0, rejected: [] });

		// Multi-turn undo spanning the external edit refuses to clobber it.
		const multiTurnDryRun = await client.request({
			type: "revert_file_changes",
			sinceMs: 0,
			turnIds: ["turn-a", "turn-after-external"],
			checkout: launchDir,
			dryRun: true,
		});
		expect(multiTurnDryRun.success).toBe(true);
		expect(multiTurnDryRun.data).toMatchObject({
			restored: [],
			skipped: [{ path: existingTracked, reason: "Someone else changed it between this chat's edits." }],
		});

		// Undoing only the post-external-edit turn cleanly restores the external edit's bytes.
		const singleTurnRevert = await client.request({
			type: "revert_file_changes",
			sinceMs: 0,
			turnId: "turn-after-external",
			checkout: launchDir,
		});
		expect(singleTurnRevert.success).toBe(true);
		expect(singleTurnRevert.data).toMatchObject({ restored: [existingTracked], skipped: [] });
		expect(fs.readFileSync(existingTracked, "utf8")).toBe("external-v2b\n");

		// P0-1: oldText: null is rejected on a Git-tracked file and on an untracked file whose disk differs.
		execFileSync("git", ["init"], { cwd: launchDir });
		const gitTracked = path.join(launchDir, "git-tracked.txt");
		fs.writeFileSync(gitTracked, "committed\n");
		execFileSync("git", ["add", "git-tracked.txt"], { cwd: launchDir });
		const untrackedMismatch = path.join(launchDir, "mismatch.txt");
		fs.writeFileSync(untrackedMismatch, "existing disk bytes\n");
		const badCreates = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-bad-create",
			diffs: [
				{
					callId: "call_git_tracked_create",
					diffIndex: 0,
					status: "completed",
					path: gitTracked,
					oldText: null,
					newText: "committed\n",
				},
				{
					callId: "call_disk_mismatch_create",
					diffIndex: 0,
					status: "completed",
					path: untrackedMismatch,
					oldText: null,
					newText: "different payload\n",
				},
			],
		});
		expect(badCreates.success).toBe(true);
		const badCreateData = badCreates.data as {
			imported: number;
			gapsRecorded: number;
			rejected: Array<{ callId: string; reason: string }>;
		};
		expect(badCreateData.imported).toBe(0);
		expect(badCreateData.gapsRecorded).toBe(2);
		expect(badCreateData.rejected.find(r => r.callId === "call_git_tracked_create")?.reason).toContain(
			"Git-tracked",
		);
		expect(badCreateData.rejected.find(r => r.callId === "call_disk_mismatch_create")?.reason).toContain(
			"different content",
		);

		// P1-2: revert_file_changes without checkout still derives real checkout and blocks symlink escape.
		const targetFile = path.join(launchDir, "mid-sym.txt");
		fs.writeFileSync(targetFile, "after-mid\n");
		const seedMid = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-mid-sym",
			diffs: [
				{
					callId: "call_mid_sym",
					diffIndex: 0,
					status: "completed",
					path: targetFile,
					oldText: "before-mid\n",
					newText: "after-mid\n",
				},
			],
		});
		expect(seedMid.success).toBe(true);
		expect(seedMid.data).toMatchObject({ imported: 1 });
		fs.unlinkSync(targetFile);
		fs.symlinkSync(outsideFile, targetFile);
		const noCheckoutRevert = await client.request({
			type: "revert_file_changes",
			sinceMs: 0,
			turnId: "turn-mid-sym",
		});
		expect(noCheckoutRevert.success).toBe(true);
		const noCheckoutData = noCheckoutRevert.data as { restored: string[]; skipped: Array<{ path: string; reason: string }> };
		expect(noCheckoutData.restored).toEqual([]);
		expect(noCheckoutData.skipped.some(s => s.reason.includes("symlink"))).toBe(true);
		expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside\n");

		// Revoked lease rejects get_file_changes, dryRun revert, non-dryRun revert, and import (P2-4).
		publish();
		const deniedGet = await client.request({
			type: "get_file_changes",
			sinceMs: 0,
			turnId: "turn-a",
			checkout: launchDir,
		});
		expect(deniedGet.success).toBe(false);
		const deniedDryRun = await client.request({
			type: "revert_file_changes",
			sinceMs: 0,
			turnId: "turn-a",
			checkout: launchDir,
			dryRun: true,
		});
		expect(deniedDryRun.success).toBe(false);
		const deniedRevert = await client.request({
			type: "revert_file_changes",
			sinceMs: 0,
			turnId: "turn-a",
			checkout: launchDir,
			dryRun: false,
		});
		expect(deniedRevert.success).toBe(false);
		const deniedImport = await client.request({
			type: "import_external_file_changes",
			checkout: launchDir,
			turnId: "turn-c",
			diffs: [],
		});
		expect(deniedImport.success).toBe(false);

		// Ordinary model prompt remains rejected on execution-only root.
		const deniedPrompt = await client.request({ type: "prompt", message: "hi" });
		expect(deniedPrompt.success).toBe(false);
	});
});
