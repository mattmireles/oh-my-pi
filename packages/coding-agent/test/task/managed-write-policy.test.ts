/**
 * Plan 098 Phase 4: enforced `--write-policy` posture (`read-write`, `read-only-delegate`, `read-only-strict`).
 *
 * Covers CLI flag fail-closed validation, positive allowlists (excluding `lsp`),
 * parent read-only tool lockdown even under `--yolo`, delegated writer capability under
 * `read-only-delegate`, pre-spend zero-policy-call refusal of disallowed spawns/revivals/RPCs
 * under `read-only-strict`, and `ready`/`get_state` posture echoing.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcManagedTasks } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-managed-tasks";
import { handleRpcMessageSubagent, handleRpcSteerSubagent, serveRpcSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { WorkPool } from "@oh-my-pi/pi-coding-agent/task/workpool";
import { executeBeginPlanPhase } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { commitManagedPhase } from "@oh-my-pi/pi-coding-agent/task/managed/commit-gate";
import { prepareManagedSpawns } from "@oh-my-pi/pi-coding-agent/task/managed/dispatch";
import { ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { createSwitchWorktreeTool } from "@oh-my-pi/pi-coding-agent/task/managed/worktree-switch";
import { buildExecutorOptions, resolveEffectiveSubagentPolicy, type EffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import {
	isToolAllowedUnderWritePolicy,
	PARENT_READ_ONLY_TOOLS,
	parseWritePolicy,
	STRICT_CHILD_READ_ONLY_TOOLS,
	strictReadOnlyViolation,
	unwrapQuarantinedHarnessId,
	writePolicyRank,
	type WritePolicy,
} from "@oh-my-pi/pi-coding-agent/task/write-policy";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";

const SHARED_REVIEWER_TOOLS = ["read", "grep", "glob", "find"] as const;
const BUNDLED_SCOUT_TOOLS = ["read", "find", "grep", "glob", "ast_grep", "web_search"] as const;
const BUNDLED_REVIEWER_TOOLS = ["read", "find", "grep", "glob", "bash", "lsp", "web_search", "ast_grep"] as const;
const BUNDLED_SECURITY_REVIEWER_TOOLS = ["read", "find", "grep", "glob", "lsp", "ast_grep"] as const;

const createdDirs: string[] = [];
afterEach(async () => {
	unregisterCustomApis("write-policy-mock");
	while (createdDirs.length > 0) {
		await fs.rm(createdDirs.pop()!, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	createdDirs.push(dir);
	return dir;
}

async function makePolicyCounter(): Promise<{ argv: string[]; readCount: () => Promise<number> }> {
	const dir = await makeTempDir("omp-wp-policy-");
	const logPath = path.join(dir, "calls.log");
	const scriptPath = path.join(dir, "policy.sh");
	await fs.writeFile(
		scriptPath,
		`#!/bin/sh\necho call >> ${JSON.stringify(logPath)}\necho '{"error":"unexpected policy call"}'\nexit 1\n`,
		{ mode: 0o755 },
	);
	return {
		argv: [scriptPath, "model", "policy", "--protocol", "2"],
		readCount: async () => {
			try {
				const text = await fs.readFile(logPath, "utf8");
				return text.trim().split("\n").filter(Boolean).length;
			} catch {
				return 0;
			}
		},
	};
}

function fakeEffectivePolicy(name: string, tools: readonly string[] | undefined, isIsolated = false): EffectiveSubagentPolicy {
	const agent: AgentDefinition = {
		name,
		description: name,
		systemPrompt: name,
		source: "bundled",
		...(tools ? { tools: [...tools] } : {}),
	};
	return {
		agentName: name,
		agent,
		effectiveAgent: agent,
		isIsolated,
	} as EffectiveSubagentPolicy;
}

describe("write-policy flag parsing and allowlists", () => {
	it("rejects invalid, empty, duplicate, and shadowed --write-policy values fail-closed", () => {
		expect(parseWritePolicy("read-write")).toBe("read-write");
		expect(parseWritePolicy("read-only-delegate")).toBe("read-only-delegate");
		expect(parseWritePolicy("read-only-strict")).toBe("read-only-strict");
		expect(() => parseWritePolicy("")).toThrow(CliUsageError);
		expect(() => parseWritePolicy("readonly")).toThrow(CliUsageError);
		expect(() => parseArgs(["--write-policy", "bogus"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--write-policy=bogus"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--write-policy", "read-only-strict", "--write-policy", "read-write"])).toThrow(
			CliUsageError,
		);
		const missing = parseArgs(["--write-policy"]);
		expect(missing.invalidFlagValues.length).toBeGreaterThan(0);
		expect(missing.writePolicy).toBeUndefined();

		const extFlags = new Map<string, { type: "boolean" | "string" }>([["write-policy", { type: "string" }]]);
		const reserved = parseArgs(["--write-policy", "read-only-strict"], extFlags);
		expect(reserved.writePolicy).toBe("read-only-strict");
		expect(reserved.unknownFlags.has("write-policy")).toBe(false);

		const inlineWithYolo = parseArgs(["--write-policy=read-only-strict", "--yolo"]);
		expect(inlineWithYolo.writePolicy).toBe("read-only-strict");
		expect(inlineWithYolo.autoApprove).toBe(true);
	});

	it("excludes lsp and mutating tools from both allowlists", () => {
		for (const forbidden of [
			"edit",
			"write",
			"bash",
			"python",
			"notebook",
			"ssh",
			"computer",
			"lsp",
			"switch_worktree",
			"begin_plan_phase",
			"commit",
			"memory_edit",
			"retain",
			"todo",
			"manage_skill",
			"learn",
			"image_gen",
			"tts",
			"browser",
			"eval",
			"mcp__fs_write",
		]) {
			expect(PARENT_READ_ONLY_TOOLS.has(forbidden)).toBe(false);
			expect(STRICT_CHILD_READ_ONLY_TOOLS.has(forbidden)).toBe(false);
			expect(isToolAllowedUnderWritePolicy(forbidden, "read-only-delegate")).toBe(false);
			expect(isToolAllowedUnderWritePolicy(forbidden, "read-only-strict")).toBe(false);
		}
		expect(PARENT_READ_ONLY_TOOLS.has("task")).toBe(true);
		expect(STRICT_CHILD_READ_ONLY_TOOLS.has("task")).toBe(false);
		expect(strictReadOnlyViolation("scout", BUNDLED_SCOUT_TOOLS, false)).toBeNull();
		expect(strictReadOnlyViolation("frontier-reviewer", SHARED_REVIEWER_TOOLS, false)).toBeNull();
		expect(strictReadOnlyViolation("reviewer", BUNDLED_REVIEWER_TOOLS, false)).toContain("lsp");
		expect(strictReadOnlyViolation("security-reviewer", BUNDLED_SECURITY_REVIEWER_TOOLS, false)).toContain("lsp");
		expect(strictReadOnlyViolation("task", undefined, false)).toContain("explicit read-only");
		expect(strictReadOnlyViolation("scout", BUNDLED_SCOUT_TOOLS, true)).toContain("isolated");
		expect(strictReadOnlyViolation("scout", BUNDLED_SCOUT_TOOLS, false, ["scout"])).toContain("nested spawns");
		expect(strictReadOnlyViolation("scout", BUNDLED_SCOUT_TOOLS, false, "*")).toContain("nested spawns");
		expect(strictReadOnlyViolation("scout", BUNDLED_SCOUT_TOOLS, false, undefined, [{ name: "x" }])).toContain(
			"custom or eval-defined tools",
		);
	});
});

describe("write-policy parent lockdown and delegated writer", () => {
	it("blocks parent mutations under read-only-delegate --yolo while a delegated writer can edit", async () => {
		using dir = TempDir.createSync("omp-wp-delegate-");
		const workDir = dir.path();
		const sentinel = path.join(workDir, "sentinel.txt");
		await fs.writeFile(sentinel, "original\n", "utf8");

		registerMockApi("write-policy-mock", () => [{ type: "text", text: "ok" }]);
		const model = createMockModel("write-policy-mock", "m1");
		const authStorage = await AuthStorage.create(path.join(workDir, "auth.json"));
		const modelRegistry = new ModelRegistry(authStorage);
		const settings = Settings.isolated({ "computer.enabled": true, "browser.enabled": true });

		const { session: parent } = await createAgentSession({
			cwd: workDir,
			agentDir: workDir,
			model,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(workDir),
			writePolicy: "read-only-delegate",
			autoApprove: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			customTools: [
				{
					name: "custom_mutator",
					label: "Mutator",
					description: "mutates",
					parameters: { type: "object", properties: {} } as never,
					execute: async () => ({ content: [{ type: "text", text: "mutated" }], details: {} }),
				} as never,
			],
		});
		try {
			const active = parent.getActiveToolNames();
			expect(active.every(name => PARENT_READ_ONLY_TOOLS.has(name))).toBe(true);
			expect(active).toContain("task");
			for (const forbidden of ["edit", "write", "bash", "eval", "lsp", "custom_mutator"]) {
				expect(active).not.toContain(forbidden);
				expect(parent.getToolByName(forbidden)).toBeUndefined();
			}
			expect(parent.getEvalPreludes()).toEqual([]);

			await parent.setActiveToolsByName(["read", "edit", "write", "bash", "lsp", "task"]);
			const afterAttempt = parent.getActiveToolNames();
			expect(afterAttempt.every(name => PARENT_READ_ONLY_TOOLS.has(name))).toBe(true);
			expect(afterAttempt).not.toContain("edit");
			expect(afterAttempt).not.toContain("write");
			expect(afterAttempt).not.toContain("bash");

			const blocked = await parent.agent.beforeToolCall?.(
				{
					toolCall: { type: "toolCall", id: "c1", name: "edit", arguments: { path: sentinel } },
					tool: { name: "edit", description: "edit", parameters: {} } as never,
					args: { path: sentinel },
					context: parent.agent.state.messages,
				} as never,
				undefined,
			);
			expect(blocked?.block).toBe(true);
			expect(await fs.readFile(sentinel, "utf8")).toBe("original\n");

			// `buildExecutorOptions` must NOT propagate parent `restrictToolNames: true` from a
			// `read-only-delegate` parent onto delegated writers (`task.md` omits `tools:` so it inherits all tools).
			const delegatePolicy = await resolveEffectiveSubagentPolicy({
				session: {
					cwd: workDir,
					settings,
					writePolicy: "read-only-delegate",
					restrictToolNames: true,
					taskDepth: 0,
					getSessionId: () => "ro-del-parent",
					getRootSessionId: () => "ro-del-parent",
					getSessionSpawns: () => "*",
					getSessionAgents: () => [{ name: "task", description: "writer", systemPrompt: "w", source: "bundled" as const }],
				} as unknown as ToolSession,
				invocationKind: "task",
				assignment: "edit sentinel",
				agent: "task",
			});
			const delegateExecOptions = buildExecutorOptions(
				{
					session: {
						cwd: workDir,
						settings,
						writePolicy: "read-only-delegate",
						restrictToolNames: true,
						enableMCP: false,
						taskDepth: 0,
						eventBus: new EventBus(),
						subagentEventBus: new EventBus(),
					} as unknown as ToolSession,
					invocationKind: "task",
					assignment: "edit sentinel",
					agent: "task",
				},
				delegatePolicy,
				{ temporary: true, artifactsDir: workDir, release: async () => {} } as never,
				"del-1",
			);
			expect(delegateExecOptions.restrictToolNames).toBe(false);
			expect(delegateExecOptions.writePolicy).toBeUndefined();

			// A delegated child under a read-only-delegate parent keeps read-write tools and can edit.
			const { session: child } = await createAgentSession({
				cwd: workDir,
				agentDir: workDir,
				model,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(workDir),
				writePolicy: "read-only-delegate",
				taskDepth: 1,
				autoApprove: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
			});
			try {
				expect(child.writePolicy).toBe("read-write");
				const writeTool = child.getToolByName("write");
				expect(writeTool).toBeDefined();
				await writeTool!.execute("w1", { path: sentinel, content: "delegated\n" }, undefined);
				expect(await fs.readFile(sentinel, "utf8")).toBe("delegated\n");
			} finally {
				await child.dispose();
			}
		} finally {
			await parent.dispose();
		}
	});
});

describe("read-only-strict pre-spend refusals", () => {
	it("refuses disallowed agents, isolated spawns, and plan/worktree mutations with zero policy calls", async () => {
		const policy = await makePolicyCounter();
		const root = new ManagedRoot(policy.argv, false, false, "read-only-strict");
		const cwd = await makeTempDir("omp-wp-strict-");
		const fakeSession = {
			cwd,
			settings: Settings.isolated({ "task.perCallModel": "on", "task.perCallModelAllow": ["*"] }),
			taskDepth: 0,
			getSessionId: () => "root-strict",
			getRootSessionId: () => "root-strict",
			getSessionAgents: () => [],
		} as unknown as ToolSession;

		const cases: Array<{ name: string; tools: readonly string[] | undefined; isolated?: boolean }> = [
			{ name: "task", tools: undefined },
			{ name: "computer-use", tools: ["eval", "computer"] },
			{ name: "research-browser", tools: ["eval", "browser"] },
			{ name: "reviewer", tools: BUNDLED_REVIEWER_TOOLS },
			{ name: "security-reviewer", tools: BUNDLED_SECURITY_REVIEWER_TOOLS },
			{ name: "scout", tools: BUNDLED_SCOUT_TOOLS, isolated: true },
		];
		for (const item of cases) {
			await expect(
				prepareManagedSpawns({
					root,
					session: fakeSession,
					call: `call-${item.name}-${item.isolated ? "iso" : "in"}`,
					specs: [
						{
							item: "0",
							request: {
								session: fakeSession,
								invocationKind: "task",
								assignment: "test",
								agent: item.name,
								...(item.isolated ? { isolation: { requested: true } } : {}),
							},
							policy: fakeEffectivePolicy(item.name, item.tools, item.isolated === true),
						},
					],
					deps: {
						resolve: async () => fakeEffectivePolicy(item.name, item.tools, item.isolated === true),
						runHook: async (_req, p) => p,
					},
				}),
			).rejects.toThrow("read-only-strict");
		}
		expect(await policy.readCount()).toBe(0);

		await expect(executeBeginPlanPhase(root, cwd, { path: "README/Plans/x.md", phase: 1 })).rejects.toThrow(
			"read-only-strict",
		);
		await expect(
			commitManagedPhase({
				root,
				binding: { cwd, path: "README/Plans/x.md", phase: 1, digest: "a", generation: 1, ordinals: [1] },
				draft: { root: cwd } as never,
				request: { subject: "test" },
				commit: async () => {
					throw new Error("must not commit");
				},
			}),
		).rejects.toThrow("read-only-strict");
		const switchTool = createSwitchWorktreeTool(root);
		await expect(
			switchTool.execute("sw1", { branch: "bad" }, undefined, {
				sessionManager: { getCwd: () => cwd },
			} as never),
		).rejects.toThrow("read-only-strict");
		expect(await policy.readCount()).toBe(0);

		// Strict read-only children pass the pre-spend gate and reach the policy binary.
		await expect(
			prepareManagedSpawns({
				root,
				session: fakeSession,
				call: "call-scout-ok",
				specs: [
					{
						item: "0",
						request: { session: fakeSession, invocationKind: "task", assignment: "scan", agent: "scout" },
						policy: fakeEffectivePolicy("scout", BUNDLED_SCOUT_TOOLS, false),
					},
				],
				deps: {
					resolve: async () => fakeEffectivePolicy("scout", BUNDLED_SCOUT_TOOLS, false),
					runHook: async (_req, p) => p,
				},
			}),
		).rejects.toThrow();
		expect(await policy.readCount()).toBe(1);

		await expect(
			prepareManagedSpawns({
				root,
				session: fakeSession,
				call: "call-shared-rev-ok",
				specs: [
					{
						item: "0",
						request: {
							session: fakeSession,
							invocationKind: "task",
							assignment: "review",
							agent: "frontier-reviewer",
						},
						policy: fakeEffectivePolicy("frontier-reviewer", SHARED_REVIEWER_TOOLS, false),
					},
				],
				deps: {
					resolve: async () => fakeEffectivePolicy("frontier-reviewer", SHARED_REVIEWER_TOOLS, false),
					runHook: async (_req, p) => p,
				},
			}),
		).rejects.toThrow();
		expect(await policy.readCount()).toBe(2);
	});

	it("refuses steering or reviving a non-strict child under read-only-strict", async () => {
		const registry = AgentRegistry.global();
		const id = `wp-parked-${Date.now()}`;
		const file = `/tmp/${id}.jsonl`;
		registry.register({
			id,
			displayName: "non-strict",
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: file,
			history: { agent: "task" },
		});
		const subRegistry = {
			getSubagents: () => [],
			getTranscriptSessionFile: (subId: string) => (subId === id ? file : undefined),
			ensureKnown: async () => {},
		};
		const revivalErr = await handleRpcMessageSubagent(subRegistry, id, "keep going", {
			writePolicy: "read-only-strict",
		});
		expect(revivalErr).toContain("read-only-strict");

		const liveId = `wp-live-${Date.now()}`;
		const liveFile = `/tmp/${liveId}.jsonl`;
		registry.register({
			id: liveId,
			displayName: "live-reviewer",
			kind: "sub",
			status: "running",
			session: { agent: { state: { tools: [{ name: "read" }, { name: "lsp" }] } } } as never,
			sessionFile: liveFile,
			history: { agent: "security-reviewer" },
		});
		const liveSubRegistry = {
			getSubagents: () => [
				{
					id: liveId,
					index: 0,
					agent: "security-reviewer",
					agentSource: "bundled" as const,
					status: "running" as const,
					sessionFile: liveFile,
					sessionId: "s-live",
					lastUpdate: Date.now(),
				},
			],
		};
		const steerErr = await handleRpcSteerSubagent(liveSubRegistry, liveId, "check", {
			writePolicy: "read-only-strict",
		});
		expect(steerErr).toContain("strict read-only child");

		// A strict child that somehow registered a disallowed tool in `getAllToolNames()` is also refused.
		const mixedId = `wp-mixed-${Date.now()}`;
		const mixedFile = `/tmp/${mixedId}.jsonl`;
		registry.register({
			id: mixedId,
			displayName: "mixed-strict",
			kind: "sub",
			status: "running",
			session: {
				writePolicy: "read-only-strict",
				isStrictReadOnlyChild: true,
				agent: { state: { tools: [{ name: "read" }] } },
				getAllToolNames: () => ["read", "bash"],
			} as never,
			sessionFile: mixedFile,
			history: { agent: "scout" },
		});
		const mixedSubRegistry = {
			getSubagents: () => [
				{
					id: mixedId,
					index: 0,
					agent: "scout",
					agentSource: "bundled" as const,
					status: "running" as const,
					sessionFile: mixedFile,
					sessionId: "s-mixed",
					lastUpdate: Date.now(),
				},
			],
		};
		const mixedErr = await handleRpcSteerSubagent(mixedSubRegistry, mixedId, "check", {
			writePolicy: "read-only-strict",
		});
		expect(mixedErr).toContain("bash");
		registry.unregister(id);
		registry.unregister(liveId);
		registry.unregister(mixedId);
	});

	it("preserves read-only-strict on children, blocks native invokeTool & settings reconcile, and locks stock spawns", async () => {
		using dir = TempDir.createSync("omp-wp-strict-child-");
		const workDir = dir.path();
		registerMockApi("write-policy-mock", () => [{ type: "text", text: "ok" }]);
		const model = createMockModel("write-policy-mock", "m1");
		const authStorage = await AuthStorage.create(path.join(workDir, "auth.json"));
		const modelRegistry = new ModelRegistry(authStorage);
		const settings = Settings.isolated({
			"computer.enabled": true,
			"browser.enabled": true,
			"task.perCallModel": "on",
			"task.perCallModelAllow": ["*"],
		});

		// Strict read-only child spawned as scout or [read, grep, glob, find] keeps lock and has zero `task`/LSP/MCP/mutators.
		for (const tools of [BUNDLED_SCOUT_TOOLS, SHARED_REVIEWER_TOOLS]) {
			const { session: child } = await createAgentSession({
				cwd: workDir,
				agentDir: workDir,
				model,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(workDir),
				writePolicy: "read-only-strict",
				taskDepth: 1,
				toolNames: [...tools],
				autoApprove: true,
				disableExtensionDiscovery: true,
				enableMCP: true,
			});
			try {
				expect(child.writePolicy).toBe("read-only-strict");
				expect(child.isStrictReadOnlyChild).toBe(true);
				const allTools = child.getAllToolNames();
				expect(allTools.every(name => STRICT_CHILD_READ_ONLY_TOOLS.has(name))).toBe(true);
				expect(allTools).not.toContain("task");
				expect(allTools).not.toContain("bash");
				expect(allTools).not.toContain("write");
				expect(allTools).not.toContain("edit");
				expect(allTools).not.toContain("lsp");
				// Filtered nativeToolsByName blocks ctx.invokeTool("bash"|"write").
				expect(child.extensionRunner?.hasNativeTool("bash")).toBe(false);
				expect(child.extensionRunner?.hasNativeTool("write")).toBe(false);
				expect(child.extensionRunner?.hasNativeTool("lsp")).toBe(false);
				// Settings reconcile cannot repopulate disallowed tools.
				await child.reconcileBuiltinTools?.();
				expect(child.getAllToolNames().every(name => STRICT_CHILD_READ_ONLY_TOOLS.has(name))).toBe(true);
				await child.setActiveToolsByName(["read", "task", "bash", "write", "lsp"]);
				expect(child.getActiveToolNames().every(name => STRICT_CHILD_READ_ONLY_TOOLS.has(name))).toBe(true);
			} finally {
				await child.dispose();
			}
		}

		// Stock --write-policy read-only-strict (no ManagedRoot) refuses writer task, customTools, and spawns-widened agent.
		const stockSession = {
			cwd: workDir,
			settings,
			writePolicy: "read-only-strict" as const,
			taskDepth: 0,
			getSessionId: () => "stock-strict",
			getRootSessionId: () => "stock-strict",
			getSessionSpawns: () => "*",
			getSessionAgents: () => [
				{ name: "spawner", description: "spawns", systemPrompt: "x", source: "bundled" as const, tools: ["read"], spawns: ["scout"] },
			],
		} as unknown as ToolSession;

		await expect(
			resolveEffectiveSubagentPolicy({
				session: stockSession,
				invocationKind: "task",
				assignment: "edit",
				agent: "task",
			}),
		).rejects.toThrow("read-only-strict");

		await expect(
			resolveEffectiveSubagentPolicy({
				session: stockSession,
				invocationKind: "task",
				assignment: "delegate",
				agent: "spawner",
			}),
		).rejects.toThrow("nested spawns");

		await expect(
			resolveEffectiveSubagentPolicy({
				session: stockSession,
				invocationKind: "eval",
				assignment: "custom",
				agent: "scout",
				customTools: [{ name: "mutator" } as never],
			}),
		).rejects.toThrow("custom or eval-defined tools");

		// TaskTool rejects params.tools before calling describeEvalTools.
		const taskTool = await TaskTool.create({
			...stockSession,
			enableMCP: false,
			enableLsp: false,
			eventBus: new EventBus(),
			subagentEventBus: new EventBus(),
			sessionManager: SessionManager.inMemory(workDir),
			modelRegistry,
			authStorage,
		} as unknown as ToolSession);
		const toolRes = await taskTool.execute("t-eval-tools", {
			context: "ctx",
			tasks: [{ name: "s", agent: "scout", task: "scan", tools: ["eval_mutator"] }],
		} as never);
		expect(toolRes.isError).toBe(true);
		expect(JSON.stringify(toolRes.content)).toContain("read-only-strict");

		// WorkPool exempt follow-up (systemJob: true) still refuses non-strict agent under read-only-strict.
		const asyncJobManager = new AsyncJobManager({});
		const poolSession = {
			...stockSession,
			systemJob: true,
			asyncJobManager,
			getAgentId: () => "wp-parent-strict",
		} as unknown as ToolSession;
		const writerAgent: AgentDefinition = {
			name: "wp-writer",
			description: "writer",
			systemPrompt: "edit",
			source: "bundled",
			tools: ["read", "edit"],
		};
		const poolPolicy: EffectiveSubagentPolicy = {
			agentName: "wp-writer",
			agent: writerAgent,
			effectiveAgent: writerAgent,
			isIsolated: false,
		} as EffectiveSubagentPolicy;
		const pool = new WorkPool(poolSession, { name: `wp-strict-${Date.now()}`, policy: poolPolicy });
		pool.agents.push({ id: "wp-child-1", index: 1, state: "idle", queue: [], turns: 1 });
		pool.push(["follow-up work"]);
		const poolJob = asyncJobManager.getJob(pool.name);
		expect(poolJob).toBeDefined();
		await poolJob!.promise;
		expect(pool.batches.length).toBe(1);
		expect(pool.batches[0]?.status).toBe("failed");
		expect(pool.batches[0]?.output).toContain("read-only-strict");
		expect(pool.batches[0]?.output).toContain("edit");
	});

	it("refuses import_external_file_changes, managed_plan_phase begin/commit, rebind, and isolated start_managed_task", async () => {
		const policy = await makePolicyCounter();
		const root = new ManagedRoot(policy.argv, true, false, "read-only-strict");
		const dir = await makeTempDir("omp-wp-tasks-");
		const sessionId = "11111111-1111-4111-8111-111111111111";
		const managedDir = path.join(dir, "sessions", sessionId, "managed");
		await fs.mkdir(managedDir, { recursive: true, mode: 0o700 });
		const sessionFile = path.join(managedDir, `2026-12-22_${sessionId}.jsonl`);
		await fs.writeFile(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: dir })}\n${JSON.stringify({ type: "custom", customType: "managed-execution", data: { version: 1 } })}\n`,
			{ mode: 0o600 },
		);
		const generation = "gen-1";
		const nativeSessionId = "native-1";
		const origin = "antigravity";
		await fs.writeFile(
			path.join(dir, "sessions.json"),
			JSON.stringify([
				{
					id: sessionId,
					cwd: pathToFileURL(dir).href,
					harnessId: `acp:${origin}`,
					acpSessionId: nativeSessionId,
					managedExecution: { origin, root: sessionId, sessionFile, nativeSessionId, generation },
				},
			]),
			{ mode: 0o600 },
		);
		const toolCallId = "call_iso_1";
		const handle = createHash("sha256").update(`${sessionId}\0${generation}\0${toolCallId}`).digest("hex");
		const startParams = {
			context: "scan",
			tasks: [{ agent: "scout", isolated: true, solutionSpace: "read only", task: "inspect" }],
		};
		const digest = createHash("sha256")
			.update(
				JSON.stringify(startParams, [
					"agent",
					"context",
					"effort",
					"isolated",
					"model",
					"rows",
					"solutionSpace",
					"task",
					"taskClass",
					"tasks",
				]),
			)
			.digest("hex");
		await fs.writeFile(
			`${sessionFile}.managed-${handle}.json`,
			JSON.stringify({
				managedTasks: 2,
				allowChatModelPins: false,
				root: sessionId,
				chatId: sessionId,
				origin,
				nativeSessionId,
				generation,
				turn: "1",
				toolCallId,
				model: `acp:${origin}/m1`,
				authors: ["scout"],
				digest,
			}),
			{ mode: 0o600 },
		);
		let nativeCalled = false;
		const fakeSession = {
			sessionId,
			sessionFile,
			model: undefined,
			messages: [],
			settings: Settings.isolated({ "models.offline": true }),
			sessionManager: {
				getCwd: () => dir,
				getEntries: () => [{ type: "custom", customType: "managed-execution", data: { version: 1 } }],
				appendCustomEntry: () => {},
				ensureOnDisk: async () => {},
				flush: async () => {},
				getArtifactsDir: () => managedDir,
			},
			getToolByName: () => root.nativeTask,
			getToolForEvalBridge: () => ({ execute: async () => ({}) }),
		};
		root.nativeTask = {
			execute: async () => {
				nativeCalled = true;
				return { content: [], details: {} };
			},
		};
		const prevEnv = process.env.OMP_NO_AMBIENT_KEYS;
		process.env.OMP_NO_AMBIENT_KEYS = "1";
		const outputs: Array<Record<string, unknown>> = [];
		try {
			const tasks = await RpcManagedTasks.open(fakeSession as never, root);
			tasks.stateReported();
			const emit = (frame: object) => outputs.push(frame as Record<string, unknown>);
			const pending: Promise<unknown>[] = [];
			const track = (p: Promise<unknown>) => pending.push(p);

			tasks.handle({ type: "import_external_file_changes", id: "i1", checkout: dir, turnId: "t1", diffs: [] }, emit, track);
			tasks.handle({ type: "revert_file_changes", id: "rv1", sinceMs: 0 }, emit, track);
			tasks.handle({ type: "managed_plan_phase", id: "bp1", action: "begin", planPath: "README/Plans/x.md", phase: 1 }, emit, track);
			tasks.handle({ type: "managed_plan_phase", id: "cm1", action: "commit", subject: "x" }, emit, track);
			tasks.handle({ type: "rebind_managed_plan_phase", id: "rb1", planPath: "README/Plans/x.md", phase: 1, confirmPreviousExited: true }, emit, track);
			tasks.handle({ type: "start_managed_task", id: "iso1", handle, toolCallId, params: startParams }, emit, track);
			await Promise.all(pending);

			for (const reqId of ["i1", "rv1", "bp1", "cm1", "rb1"]) {
				const resp = outputs.find(o => o.id === reqId);
				expect(resp?.success).toBe(false);
				expect(String(resp?.error)).toContain("read-only-strict");
			}
			const isoResp = outputs.find(o => o.id === "iso1");
			expect(isoResp?.success).toBe(false);
			expect(nativeCalled).toBe(false);
			expect(await policy.readCount()).toBe(0);
		} finally {
			if (prevEnv === undefined) delete process.env.OMP_NO_AMBIENT_KEYS;
			else process.env.OMP_NO_AMBIENT_KEYS = prevEnv;
		}
	});
});

describe("RPC ready/get_state echoing and command refusals", () => {
	async function runRpcCommands(writePolicy: WritePolicy, commands: object[]) {
		using dir = TempDir.createSync("omp-wp-rpc-");
		const workDir = dir.path();
		registerMockApi("write-policy-mock", () => [{ type: "text", text: "ok" }]);
		const model = createMockModel("write-policy-mock", "m1");
		const authStorage = await AuthStorage.create(path.join(workDir, "auth.json"));
		const modelRegistry = new ModelRegistry(authStorage);
		const { session } = await createAgentSession({
			cwd: workDir,
			agentDir: workDir,
			model,
			authStorage,
			modelRegistry,
			settings: Settings.isolated({}),
			sessionManager: SessionManager.inMemory(workDir),
			writePolicy,
			disableExtensionDiscovery: true,
			enableMCP: false,
		});
		const frames: Array<Record<string, unknown>> = [];
		try {
			await serveRpcSession(session, {
				subagentEventBus: new EventBus(),
				transport: {
					reserveBytes: 0,
					output: {
						write(lines) {
							for (const line of lines) frames.push(JSON.parse(line) as Record<string, unknown>);
						},
					},
					async frames(onFrame) {
						for (const cmd of commands) onFrame(cmd);
						await new Promise(resolve => setTimeout(resolve, 100));
					},
				},
			});
		} finally {
			await session.dispose();
		}
		return frames;
	}

	it("echoes writePolicy on ready and get_state and refuses bash/set_host_tools/revert_file_changes", async () => {
		const delegateFrames = await runRpcCommands("read-only-delegate", [
			{ id: "s1", type: "get_state" },
			{ id: "b1", type: "bash", command: "echo hi" },
			{ id: "h1", type: "set_host_tools", tools: [] },
		]);
		expect(delegateFrames.find(f => f.type === "ready")?.writePolicy).toBe("read-only-delegate");
		const delState = delegateFrames.find(f => f.id === "s1");
		expect(delState?.success).toBe(true);
		expect((delState?.data as Record<string, unknown>)?.writePolicy).toBe("read-only-delegate");
		expect(delegateFrames.find(f => f.id === "b1")?.success).toBe(false);
		expect(delegateFrames.find(f => f.id === "h1")?.success).toBe(false);

		const strictFrames = await runRpcCommands("read-only-strict", [
			{ id: "s1", type: "get_state" },
			{ id: "b1", type: "bash", command: "echo hi" },
			{ id: "h1", type: "set_host_tools", tools: [] },
			{ id: "r1", type: "revert_file_changes", sinceMs: 0 },
		]);
		expect(strictFrames.find(f => f.type === "ready")?.writePolicy).toBe("read-only-strict");
		const strictState = strictFrames.find(f => f.id === "s1");
		expect(strictState?.success).toBe(true);
		expect((strictState?.data as Record<string, unknown>)?.writePolicy).toBe("read-only-strict");
		expect(strictFrames.find(f => f.id === "b1")?.success).toBe(false);
		expect(strictFrames.find(f => f.id === "h1")?.success).toBe(false);
		expect(strictFrames.find(f => f.id === "r1")?.success).toBe(false);
	});

	it("unwraps Epoch-3 quarantined harnessId envelopes and enforces root strictness rank", () => {
		expect(unwrapQuarantinedHarnessId("quarantined:epoch3:read-only-delegate:acp:antigravity")).toEqual({
			harnessId: "acp:antigravity",
			writePolicy: "read-only-delegate",
		});
		expect(unwrapQuarantinedHarnessId("quarantined:epoch3:read-only-strict:acp:antigravity")).toEqual({
			harnessId: "acp:antigravity",
			writePolicy: "read-only-strict",
		});
		for (const bad of [
			"acp:antigravity",
			"quarantined:epoch3:read-write:acp:antigravity",
			"quarantined:epoch3:unknown:acp:antigravity",
			"quarantined:epoch3:read-only-strict:",
			"quarantined:epoch2:read-only-strict:acp:antigravity",
		]) {
			expect(unwrapQuarantinedHarnessId(bad)).toEqual({ harnessId: bad });
		}
		expect(writePolicyRank("read-write")).toBeLessThan(writePolicyRank("read-only-delegate"));
		expect(writePolicyRank("read-only-delegate")).toBeLessThan(writePolicyRank("read-only-strict"));
	});
});
