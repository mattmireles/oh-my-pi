import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { createSwitchWorktreeTool } from "@oh-my-pi/pi-coding-agent/task/managed/worktree-switch";
import type { ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { pendingWorktreeSwitch, takePendingWorktreeSwitch } from "@oh-my-pi/pi-coding-agent/session/worktree-switch-state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectDir, setProjectDir, setWorktreesDir } from "@oh-my-pi/pi-utils";

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	}
	return result.stdout.toString().trim();
}

function repoAt(root: string, name: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(dir, "file.txt"), "committed\n");
	git(dir, "add", ".");
	git(dir, "-c", "user.email=test@example.invalid", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
	return dir;
}

describe("switch_worktree managed tool", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let settings: Settings;
	let sessionManager: SessionManager;
	let savedWorktreeDir: string | undefined;
	let savedCwd: string;
	let savedProjectDir: string;
	let managedRoot: ManagedRoot;

	beforeEach(async () => {
		savedCwd = process.cwd();
		savedProjectDir = getProjectDir();
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-worktree-switch-")));
		savedWorktreeDir = process.env.OMP_WORKTREE_DIR;
		delete process.env.OMP_WORKTREE_DIR;
		setWorktreesDir(path.join(root, "managed-worktrees"));
		repo = repoAt(root, "repo");
		agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		settings = await Settings.loadIsolated({ cwd: repo, agentDir });
		sessionManager = SessionManager.create(repo, path.join(agentDir, "sessions"));
		managedRoot = {
			bindings: new Map(),
			hasActivePhaseCommit: () => false,
		} as unknown as ManagedRoot;
	});

	afterEach(() => {
		setWorktreesDir(undefined);
		if (savedWorktreeDir === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = savedWorktreeDir;
		if (savedCwd) process.chdir(savedCwd);
		if (savedProjectDir) setProjectDir(savedProjectDir);
		AgentStorage.close();
		fs.rmSync(root, { recursive: true, force: true });
	});

	function context(overrides: Record<string, unknown> = {}): CustomToolContext {
		// The tool reads only cwd/session id/tool batch/settings from its context.
		return {
			sessionManager,
			settings,
			toolCall: undefined,
			...overrides,
		} as unknown as CustomToolContext;
	}

	it("refuses a mixed tool batch and a bound phase before scheduling", async () => {
		const tool = createSwitchWorktreeTool(managedRoot);
		await expect(
			tool.execute(
				"call-1",
				{ path: repo },
				undefined,
				context({ toolCall: { batchId: "b", index: 0, total: 2, toolCalls: [] } }),
			),
		).rejects.toThrow(/alone in its own tool batch/);

		(managedRoot.bindings as Map<string, unknown>).set(repo, {
			cwd: repo,
			path: "README/Plans/096-chat-and-task-worktrees-plan.md",
			phase: 2,
			digest: "d",
			generation: 1,
			ordinals: [1, 2],
		});
		await expect(tool.execute("call-2", { path: repo }, undefined, context())).rejects.toThrow(/while phase 2/);
		expect(pendingWorktreeSwitch(sessionManager)).toBeUndefined();
	});

	it("validates and schedules an existing registered worktree", async () => {
		const linked = path.join(root, "linked");
		git(repo, "worktree", "add", "-q", "-b", "linked-branch", "--", linked, "HEAD");
		fs.writeFileSync(path.join(repo, "file.txt"), "local edits\n");
		const tool = createSwitchWorktreeTool(managedRoot);
		const result = await tool.execute("call-3", { path: linked }, undefined, context());
		expect(result.content[0]).toMatchObject({ type: "text" });
		const pending = pendingWorktreeSwitch(sessionManager);
		expect(pending).toMatchObject({ target: fs.realpathSync(linked), branch: "linked-branch", created: false });
		expect(takePendingWorktreeSwitch(sessionManager)).toEqual(pending);
		expect(pendingWorktreeSwitch(sessionManager)).toBeUndefined();
		expect(fs.readFileSync(path.join(repo, "file.txt"), "utf8")).toBe("local edits\n");
	});

	it("creates a fresh clean worktree from HEAD and keeps dirty source edits", async () => {
		fs.writeFileSync(path.join(repo, "file.txt"), "local edits\n");
		const tool = createSwitchWorktreeTool(managedRoot);
		const result = await tool.execute("call-4", { branch: "switch-clean" }, undefined, context());
		const pending = pendingWorktreeSwitch(sessionManager);
		expect(pending).toMatchObject({ branch: "switch-clean", created: true });
		expect(pending!.target).toStartWith(path.join(root, "managed-worktrees"));
		expect(fs.readFileSync(path.join(pending!.target, "file.txt"), "utf8")).toBe("committed\n");
		expect(fs.readFileSync(path.join(repo, "file.txt"), "utf8")).toBe("local edits\n");
		expect(result.details).toMatchObject({ branch: "switch-clean", created: true });
		takePendingWorktreeSwitch(sessionManager);
	});

	it("refuses a checkout from another repository and a second pending switch", async () => {
		const other = repoAt(root, "other");
		const tool = createSwitchWorktreeTool(managedRoot);
		await expect(tool.execute("call-5", { path: other }, undefined, context())).rejects.toThrow(/another repository/);
		await tool.execute("call-6", { path: repo }, undefined, context());
		await expect(tool.execute("call-7", { path: repo }, undefined, context())).rejects.toThrow(/already scheduled/);
		takePendingWorktreeSwitch(sessionManager);
	});

	it("moves the session before the next model request and reports the destination", async () => {
		const linked = path.join(root, "linked-e2e");
		git(repo, "worktree", "add", "-q", "-b", "linked-e2e-branch", "--", linked, "HEAD");
		fs.writeFileSync(path.join(repo, "file.txt"), "source edits stay\n");
		const kit = new LeanSessionKit("omp-worktree-switch-e2e-", { keys: ["openai"] });
		try {
			const session = await kit.start({
				cwd: repo,
				subagentPolicy: ["/usr/bin/false"],
				hasUI: true,
			});
			const mock = createMockModel({
				responses: [
					{
						content: [
							{ type: "toolCall", id: "call-switch", name: "switch_worktree", arguments: { path: linked } },
						],
					},
					{ content: ["continued in the destination"] },
				],
			});
			session.agent.streamFn = mock.stream;
			await session.prompt("Switch to the linked checkout and continue.");
			expect(fs.realpathSync(session.sessionManager.getCwd())).toBe(fs.realpathSync(linked));
			expect(mock.calls.length).toBeGreaterThanOrEqual(2);
			const transcript = session.messages.map(message => JSON.stringify(message)).join("\n");
			expect(transcript).toContain(fs.realpathSync(linked));
			expect(transcript).toContain("Switched to");
			expect(transcript).toContain("linked-e2e-branch");
			expect(fs.readFileSync(path.join(repo, "file.txt"), "utf8")).toBe("source edits stay\n");
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	});
});
