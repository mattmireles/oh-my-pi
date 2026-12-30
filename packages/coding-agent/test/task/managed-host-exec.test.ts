/**
 * Plan 094 Phase 2: pull-only host Antigravity inventory, authenticated host_exec RPC bridge,
 * prepare-all-before-spend barrier, honest runtime-readback verification, strict JSON output
 * validation, cancellation spend semantics, and real Borg CLI policy dispatch.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	type HostExecRunCallbacks,
	type RpcHostExecReply,
	type RpcHostExecRequest,
	type RpcHostExecRunParams,
	type RpcHostExecTerminalReply,
	RpcHostExecBridge,
} from "../../src/modes/rpc/host-exec";
import { SessionAccountPoolScope } from "../../src/config/account-pools";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AuthStorage } from "../../src/session/auth-storage";
import { ManagedSessionGate } from "../../src/task/managed/authorization";
import { judgeServing } from "../../src/task/managed/evidence";
import {
	runHostExecAntigravitySubprocess,
	validateNativeAgyStructuredOutput,
} from "../../src/task/managed/host-exec-runner";
import {
	discardPreparedSpawn,
	finishManagedSpawn,
	type PreparedManagedSpawn,
	prepareManagedSpawns,
	replaceRejectedSpawn,
} from "../../src/task/managed/dispatch";
import {
	filterHostOffersForAgent,
	isNativeAgyReadOnlyCandidate,
	nativeAgyModeForCandidate,
} from "../../src/task/managed/offers";
import { ManagedRoot, adoptManagedRoot, managedRootById } from "../../src/task/managed/roots";
import type { ManagedRouteAuthorization } from "../../src/task/managed/types";
import { type EffectiveSubagentPolicy, runStructuredSubagent } from "../../src/task/structured-subagent";
import { createShardHome, ShardClient } from "../helpers/shard-harness";
import { taskSession, testAgent } from "../helpers/Ucodingagen10";

const checkout = process.env.BORG_POLICY_CHECKOUT;
const HELIUM = "acp:antigravity/gemini-helium";
const NEON = "acp:antigravity/gemini-4-neon";
const AGY_POOL = createHash("sha256").update("antigravity/native-cli/Gemini Models").digest("hex");
const DEEPSEEK = "lunaroute/deepseek-4.1-flash-1214";
const SOL = "openai-codex/gpt-6.2-sol";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function testSubagentPolicy(
	name: string,
	tools?: string[],
	source: "bundled" | "project" | "user" = "bundled",
): EffectiveSubagentPolicy {
	const agent = { ...testAgent(name), ...(tools !== undefined ? { tools } : {}), source };
	return {
		discovery: { agents: [agent], projectAgentsDir: null },
		agentName: name,
		agent,
		effectiveAgent: agent,
		structured: false,
		schema: { schema: undefined, source: "none", mode: "strict", outputSchemaOverridesAgent: false },
		planMode: false,
		isIsolated: false,
		mergeMode: "patch",
		applyChanges: true,
		enableLsp: false,
		enableIrc: false,
	};
}

function deepseekModel(): Model<"openai-completions"> {
	return buildModel({
		provider: "lunaroute",
		id: "deepseek-4.1-flash-1214",
		name: "DeepSeek 4.1 Flash",
		api: "openai-completions",
		baseUrl: "https://api.lunaroute.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
}

function agyAuth(overrides: Partial<ManagedRouteAuthorization> = {}): ManagedRouteAuthorization {
	return {
		kind: "route",
		protocol: 2,
		harness: "antigravity",
		offer: "offer-agy-1",
		root: "root-omp-1",
		cwd: "/tmp/ws",
		call: "call-1",
		item: "0",
		attempt: 1,
		agent: "reviewer",
		route: HELIUM,
		level: "medium",
		pool: AGY_POOL,
		holds: ["hold-1"],
		hostExec: {
			capToken: "cap-token-1",
			requestKey: "req-key-1",
			readOnly: true,
		},
		...overrides,
	};
}

function makeFakeSession(cwd: string, settings: Settings, rootId: string) {
	return {
		cwd,
		settings,
		getRootSessionId: () => rootId,
		getSessionId: () => rootId,
		getActiveModel: () => ({ provider: "lunaroute", id: "deepseek-4.1-flash-1214", api: "openai-completions" }),
		getActiveModelString: () => DEEPSEEK,
		getModelString: () => DEEPSEEK,
		getSessionAgents: () => [],
		getSessionSpawns: () => "*",
		modelRegistry: {
			getAvailable: () => [],
			isBackgroundRefreshPending: () => false,
			awaitBackgroundRefresh: async () => {},
			// No Fireworks login: the ambient-key-lock Fireworks offer probe reads these.
			authStorage: {
				usage: { credentialPools: () => [] },
				credentials: { list: () => [] },
				keys: { source: () => undefined },
			},
		},
	} as any;
}

describe("hostExec RPC bridge & capability gating", () => {
	it("stays disabled until host_exec_reply enabled arrives and enforces cancel on abort", async () => {
		const sent: RpcHostExecRequest[] = [];
		const bridge = new RpcHostExecBridge(frame => sent.push(frame));
		expect(bridge.isEnabled).toBe(false);
		await expect(bridge.inventory()).rejects.toThrow(/not enabled/);

		expect(
			bridge.handleReply({ type: "host_exec_reply", id: "boot", state: "enabled", hostExec: 1, capToken: "cap-1" }),
		).toBe(true);
		expect(bridge.isEnabled).toBe(true);
		expect(bridge.capToken).toBe("cap-1");

		const invPromise = bridge.inventory();
		const invReq = sent.at(-1)!;
		expect(invReq.op).toBe("inventory");
		bridge.handleReply({
			type: "host_exec_reply",
			id: invReq.id,
			state: "offered",
			capToken: "cap-2",
			offers: [
				{
					harness: "antigravity",
					route: HELIUM,
					displayName: "Gemini Helium",
					levels: ["low", "medium"],
					pool: AGY_POOL,
				},
			],
		});
		const offered = await invPromise;
		expect(offered.offers).toHaveLength(1);
		expect(bridge.capToken).toBe("cap-2");

		const abort = new AbortController();
		let startedSeen = false;
		const runPromise = bridge.run(
			{
				requestKey: "rk-1",
				childId: "c-1",
				root: "r-1",
				call: "call-1",
				item: "0",
				attempt: 1,
				agent: "reviewer",
				route: HELIUM,
				level: "medium",
				pool: AGY_POOL,
				readOnly: true,
				cwd: "/tmp/ws",
				prompt: "review",
			},
			{
				onStarted: () => {
					startedSeen = true;
				},
			},
			abort.signal,
		);
		const runReq = sent.at(-1)!;
		expect(runReq.op).toBe("run");
		expect((runReq as any).capToken).toBe("cap-2");
		bridge.handleReply({
			type: "host_exec_reply",
			id: runReq.id,
			state: "started",
			nativeSessionId: "agy-s1",
			spendPossible: true,
		});
		expect(startedSeen).toBe(true);
		abort.abort();
		await expect(runPromise).rejects.toThrow(/aborted/);
		expect(sent.at(-1)).toMatchObject({ op: "cancel", targetId: runReq.id, requestKey: "rk-1" });
	});

	it("advertises hostExec: 1 on v2 chat sessions and managedTasks: 2 execution roots (never on unmanaged)", async () => {
		const home = createShardHome(
			"http://127.0.0.1:1",
			["task:", '  perCallModel: "on"', "  structured: false", "advisor:", "  enabled: false"].join("\n"),
		);
		cleanups.push(home.cleanup);
		const runtime = path.join(home.home, ".borg", "omp");
		const sessionDir = path.join(runtime, "sessions", crypto.randomUUID(), "managed");
		fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
		const policy = [
			checkout ? path.join(checkout, "apps/cli/bin/borg") : "/usr/bin/false",
			"model",
			"policy",
			"--protocol",
			"2",
		];

		// 1. Ordinary v2 managed chat session -> hostExec: 1 on ready AND get_state.
		const savedAmbientLock = process.env.OMP_NO_AMBIENT_KEYS;
		process.env.OMP_NO_AMBIENT_KEYS = "1";
		let chatClient: ShardClient | undefined;
		try {
			chatClient = new ShardClient(home, {
				mode: "rpc-ui",
				extraArgs: [
					"--no-lsp",
					"--no-extensions",
					"--no-skills",
					"--no-context-files",
					"--subagent-policy",
					JSON.stringify(policy),
				],
			});
			const spawnedChat = chatClient;
			cleanups.push(() => (spawnedChat.proc.exitCode === null ? spawnedChat.stop() : undefined));
			const chatReady = await chatClient.waitFor(frame => frame.type === "ready");
			expect(chatReady.hostExec).toBe(1);
			const chatState = await chatClient.request({ type: "get_state" });
			expect((chatState.data as Record<string, unknown>).hostExec).toBe(1);
			expect(chatState.data).toHaveProperty("fireworksUltraFast", 1);
			await chatClient.stop();
		} finally {
			if (savedAmbientLock === undefined) delete process.env.OMP_NO_AMBIENT_KEYS;
			else process.env.OMP_NO_AMBIENT_KEYS = savedAmbientLock;
		}

		// 2. Execution-only root (--managed-tasks 2) -> hostExec: 1 on ready AND get_state.
		const execClient = new ShardClient(home, {
			mode: "rpc-ui",
			extraArgs: [
				"--no-lsp",
				"--no-extensions",
				"--no-skills",
				"--no-context-files",
				"--managed-tasks",
				"2",
				"--session-dir",
				sessionDir,
				"--subagent-policy",
				JSON.stringify(policy),
			],
		});
		cleanups.push(() => (execClient.proc.exitCode === null ? execClient.stop() : undefined));
		const execReady = await execClient.waitFor(frame => frame.type === "ready");
		expect(execReady.hostExec).toBe(1);
		const execState = await execClient.request({ type: "get_state" });
		expect((execState.data as Record<string, unknown>).hostExec).toBe(1);
		// An execution-only root takes no owner input, so it cannot be put on the paid Fireworks route.
		expect(execState.data).not.toHaveProperty("fireworksUltraFast");
		await execClient.stop();

		// 3. Unmanaged session -> hostExec absent.
		const plainClient = new ShardClient(home, {
			mode: "rpc-ui",
			extraArgs: ["--no-lsp", "--no-extensions", "--no-skills", "--no-context-files"],
		});
		cleanups.push(() => (plainClient.proc.exitCode === null ? plainClient.stop() : undefined));
		const plainReady = await plainClient.waitFor(frame => frame.type === "ready");
		expect(plainReady.hostExec).toBeUndefined();
		const plainState = await plainClient.request({ type: "get_state" });
		expect((plainState.data as Record<string, unknown>).hostExec).toBeUndefined();
		await plainClient.stop();

		// 4. Sharded v2 managed chat session -> hostExec: 1 routed per session.
		const shardClient = new ShardClient(home, {
			mode: "rpc-shard",
			extraArgs: [
				"--no-lsp",
				"--no-extensions",
				"--no-skills",
				"--no-context-files",
				"--subagent-policy",
				JSON.stringify(policy),
			],
		});
		cleanups.push(() => (shardClient.proc.exitCode === null ? shardClient.stop() : undefined));
		await shardClient.ready();
		const opened = await shardClient.open("s1", { cwd: home.launchDir });
		expect(opened.success).toBe(true);
		const shardSessionReady = shardClient.framesOf("s1").find(frame => frame.type === "ready");
		expect(shardSessionReady?.hostExec).toBe(1);
		const shardState = await shardClient.command("s1", { type: "get_state" });
		expect((shardState.data as Record<string, unknown>).hostExec).toBe(1);
		await shardClient.stop();
	}, 60_000);
});

describe("offer filtering & runtime-readback verification", () => {
	it("filters host offers by role, specialist/custom-tool exclusions, and task.maxEffort ceiling", () => {
		const settings = Settings.isolated({ "task.maxEffort": "medium" });
		const session = makeFakeSession("/tmp/ws", settings, "r-filter");
		const hostOffers = [
			{
				harness: "antigravity" as const,
				route: HELIUM,
				displayName: "Gemini Helium",
				levels: ["low", "medium", "high"],
				pool: AGY_POOL,
			},
		];
		const basePolicy = (
			agentName: string,
			tools: string[] | undefined,
			source: "bundled" | "project" | "user" = "bundled",
		) =>
			({
				agentName,
				agent: { ...testAgent(agentName), tools, source },
				effectiveAgent: { ...testAgent(agentName), tools, source },
			}) as any;

		// Eligible read-only reviewer gets levels capped at `medium` (never clamped).
		const revOffers = filterHostOffersForAgent(hostOffers, session, basePolicy("reviewer", ["read", "grep"]));
		expect(revOffers).toHaveLength(1);
		expect(revOffers[0]!.levels).toEqual(["low", "medium"]);
		// Offers without explicit effort levels are excluded so OMP and Borg CLI repair agree.
		expect(
			filterHostOffersForAgent(
				[{ harness: "antigravity", route: HELIUM, displayName: "No Levels", levels: [], pool: AGY_POOL }],
				session,
				basePolicy("reviewer", ["read", "grep"]),
			),
		).toEqual([]);

		// Excluded: task writer, specialist, restricted custom tools, project or user override adding edit/bash/undefined tools.
		expect(isNativeAgyReadOnlyCandidate(basePolicy("task", ["read", "edit", "bash"]))).toBe(false);
		expect(isNativeAgyReadOnlyCandidate(basePolicy("computer-use", ["read", "bash"]))).toBe(false);
		expect(isNativeAgyReadOnlyCandidate(basePolicy("reviewer", ["read", "edit"], "project"))).toBe(false);
		expect(isNativeAgyReadOnlyCandidate(basePolicy("reviewer", ["read", "edit"], "user"))).toBe(false);
		expect(isNativeAgyReadOnlyCandidate(basePolicy("reviewer", ["read", "bash"], "project"))).toBe(false);
		expect(nativeAgyModeForCandidate(basePolicy("reviewer", ["read", "bash"], "project"))).toBeNull();
		expect(isNativeAgyReadOnlyCandidate(basePolicy("reviewer", undefined, "user"))).toBe(false);
		expect(nativeAgyModeForCandidate(basePolicy("reviewer", undefined, "user"))).toBeNull();
		expect(isNativeAgyReadOnlyCandidate(basePolicy("scout", ["read"]), { restrictToolNames: true })).toBe(false);
		expect(isNativeAgyReadOnlyCandidate(basePolicy("scout", ["read"]), { customTools: [{}] })).toBe(false);
	});

	it("accepts honest runtime-readback for Antigravity only and rejects every mismatch", () => {
		const goodServed = {
			route: HELIUM,
			level: "medium",
			pool: AGY_POOL,
			attestation: "runtime-readback" as const,
			rawStopReason: "end_turn",
		};
		expect(
			judgeServing(agyAuth(), {
				exitCode: 0,
				aborted: false,
				error: undefined,
				output: "Looks clean.",
				managedEvidence: { sessionId: "agy-child-1", served: goodServed },
			}).state,
		).toBe("verified");

		// Rejects isFallback: true, non-end_turn, empty output, quota notice, wrong pool/level/route, missing/root sessionId.
		const badCases: Array<{ output: string | undefined; served: any; sessionId: string }> = [
			{ output: undefined, served: goodServed, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, level: undefined }, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, isFallback: true }, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, rawStopReason: "max_tokens" }, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, rawStopReason: null }, sessionId: "agy-child-1" },
			{ output: "   ", served: goodServed, sessionId: "agy-child-1" },
			{
				output: "Individual quota reached. Please upgrade your subscription. Resets in 5h.",
				served: goodServed,
				sessionId: "agy-child-1",
			},
			{ output: "ok", served: { ...goodServed, pool: "other-pool" }, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, level: "low" }, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, route: "acp:antigravity/gemini-4-neon" }, sessionId: "agy-child-1" },
			{ output: "ok", served: { ...goodServed, attestation: "native-stream" as const }, sessionId: "agy-child-1" },
			{ output: "ok", served: goodServed, sessionId: "" },
			{ output: "ok", served: goodServed, sessionId: "root-omp-1" },
		];
		for (const bad of badCases) {
			expect(
				judgeServing(agyAuth(), {
					exitCode: 0,
					aborted: false,
					error: undefined,
					output: bad.output,
					managedEvidence: { sessionId: bad.sessionId, served: bad.served },
				}).state,
			).toBe("unverified");
		}

		// OMP authorization must never accept runtime-readback.
		expect(
			judgeServing(agyAuth({ harness: "omp", route: SOL, hostExec: undefined }), {
				exitCode: 0,
				aborted: false,
				error: undefined,
				output: "ok",
				managedEvidence: {
					sessionId: "omp-child-1",
					served: {
						route: SOL,
						level: "medium",
						pool: AGY_POOL,
						attestation: "runtime-readback",
						isFallback: false,
					},
				},
			}).state,
		).toBe("unverified");
	});

	it("rejects arbitrary prose under strict output schema", () => {
		const schema = {
			properties: {
				verdict: { enum: ["ok", "fail"] },
			},
		};
		const prose = validateNativeAgyStructuredOutput("Looks good overall!", schema, "strict", "agent");
		expect(prose.structuredOutput.status).toBe("invalid");
		expect(prose.error).toBeDefined();
		const incomplete = validateNativeAgyStructuredOutput("{}", schema, "strict", "agent");
		expect(incomplete.structuredOutput.status).toBe("invalid");
		expect(incomplete.error).toContain("verdict");

		const fenced = validateNativeAgyStructuredOutput('```json\n{"verdict":"ok"}\n```', schema, "strict", "agent");
		expect(fenced.structuredOutput.status).toBe("valid");
		expect(fenced.error).toBeUndefined();
	});
});

describe("prepare-all-before-spend barrier, cancellation spend semantics, and real policy dispatch", () => {
	it("cancels prepared native target #1 and settles all holds refused-pre-spend if target #2 fails prepare", async () => {
		const dir = fs.mkdtempSync("/tmp/omp-host-exec-");
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const opsFile = path.join(dir, "ops.jsonl");
		const policyScript = path.join(dir, "policy.js");
		fs.writeFileSync(
			policyScript,
			`
const fs = require("node:fs");
(async () => {
  const input = JSON.parse(await Bun.stdin.text());
  fs.appendFileSync(${JSON.stringify(opsFile)}, JSON.stringify(input) + "\\n");
  if (input.op === "settle") return process.stdout.write(JSON.stringify({ protocol: 2, hold: input.hold, state: input.outcome === "refused-pre-spend" ? "released" : input.outcome, changed: true }));
  const decisions = input.items.map((item, i) => {
    const offer = input.agents[item.agent].offers.find(o => o.harness === "antigravity");
    return { item: item.item, offer: offer.offer, harness: offer.harness, route: offer.route, level: "medium", pool: offer.pool, hold: "hold-" + i, holds: ["hold-" + i], class: "reviews", tier: "B", reason: "rank" };
  });
  process.stdout.write(JSON.stringify({ protocol: 2, decisions }));
})();`,
			{ mode: 0o755 },
		);
		const binScript = path.join(dir, "policy");
		fs.writeFileSync(binScript, `#!/bin/sh\nexec ${process.execPath} ${policyScript}\n`, { mode: 0o755 });

		const rootId = "root-barrier-" + crypto.randomUUID();
		const root = new ManagedRoot([binScript, "--protocol", "2"]);
		const cancelled: string[] = [];
		let prepareCount = 0;
		let runCalls = 0;
		root.hostExec = {
			isEnabled: true,
			capToken: "cap-barrier",
			async inventory() {
				return {
					type: "host_exec_reply",
					id: "inv-1",
					state: "offered",
					capToken: "cap-barrier",
					offers: [
						{
							harness: "antigravity",
							route: HELIUM,
							displayName: "Gemini Helium",
							levels: ["low", "medium"],
							pool: AGY_POOL,
						},
					],
				};
			},
			async prepare() {
				prepareCount += 1;
				if (prepareCount === 1) return { type: "host_exec_reply", id: "p-1", state: "prepared", ok: true };
				return { type: "host_exec_reply", id: "p-2", state: "prepared", ok: false, error: "sandbox missing" };
			},
			async run() {
				runCalls += 1;
				throw new Error("run must never execute when prepare fails");
			},
			cancel(targetId) {
				cancelled.push(targetId);
			},
		};
		root.attach(() => rootId);
		cleanups.push(() => root.detach());

		const settings = Settings.isolated({ "task.perCallModel": "on" });
		const session = makeFakeSession(dir, settings, rootId);
		const makePolicy = (name: string) => testSubagentPolicy(name, ["read", "grep"], "bundled");

		await expect(
			prepareManagedSpawns({
				root,
				session,
				call: "call-mixed-1",
				specs: [
					{
						item: "0",
						request: { session, invocationKind: "task", assignment: "r1", agent: "reviewer" },
						policy: makePolicy("reviewer"),
					},
					{
						item: "1",
						request: { session, invocationKind: "task", assignment: "r2", agent: "security-reviewer" },
						policy: makePolicy("security-reviewer"),
					},
				],
				deps: {
					resolve: async req => makePolicy(req.agent ?? "reviewer"),
					runHook: async (_req, p) => p,
				},
			}),
		).rejects.toThrow(/sandbox missing/);

		expect(prepareCount).toBe(2);
		expect(cancelled).toHaveLength(1);
		expect(runCalls).toBe(0);
		const ops = fs
			.readFileSync(opsFile, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		const settles = ops.filter(o => o.op === "settle");
		expect(settles.map(s => s.outcome)).toEqual(["refused-pre-spend", "refused-pre-spend"]);
	});

	it("distinguishes pre-spend vs possible-spend cancellation and verifies real Borg policy dispatch", async () => {
		const rootId = "root-runner-" + crypto.randomUUID();
		const root = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		let replyToReturn: RpcHostExecReply = {
			type: "host_exec_reply",
			id: "r1",
			state: "terminal",
			status: "cancelled",
			spendPossible: false,
			error: "cancelled pre-spend",
		};
		root.hostExec = {
			isEnabled: true,
			capToken: "cap-r",
			async inventory() {
				return { type: "host_exec_reply", id: "i", state: "offered", capToken: "cap-r", offers: [] };
			},
			async prepare() {
				return { type: "host_exec_reply", id: "p", state: "prepared", ok: true };
			},
			async run() {
				return replyToReturn as any;
			},
			cancel() {},
		};
		root.attach(() => rootId);
		cleanups.push(() => root.detach());

		let dispatched = 0;
		const resPre = await runHostExecAntigravitySubprocess({
			cwd: "/tmp/ws",
			agent: { ...testAgent("reviewer"), tools: ["read"] },
			task: "Check",
			index: 0,
			id: "c-pre",
			rootSessionId: rootId,
			managedAuthorization: agyAuth({ root: rootId }),
			onFirstChatDispatch: () => {
				dispatched += 1;
			},
		} as any);
		expect(resPre.aborted).toBe(true);
		expect(dispatched).toBe(0);

		replyToReturn = {
			type: "host_exec_reply",
			id: "r2",
			state: "terminal",
			status: "cancelled",
			spendPossible: true,
			error: "cancelled after write",
		};
		const resPost = await runHostExecAntigravitySubprocess({
			cwd: "/tmp/ws",
			agent: { ...testAgent("reviewer"), tools: ["read"] },
			task: "Check",
			index: 0,
			id: "c-post",
			rootSessionId: rootId,
			managedAuthorization: agyAuth({ root: rootId }),
			onFirstChatDispatch: () => {
				dispatched += 1;
			},
		} as any);
		expect(resPost.aborted).toBe(true);
		expect(dispatched).toBe(1);

		if (!checkout) return;
		const dir = fs.mkdtempSync("/tmp/omp-real-policy-");
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const store = path.join(dir, "routing.sqlite");
		const overlay = path.join(dir, "board.json");
		fs.writeFileSync(
			overlay,
			JSON.stringify({
				version: 2,
				tasks: [
					{
						id: "reviews",
						boardRevision: "plan-094",
						tiers: { B: [HELIUM, SOL] },
						efforts: { [HELIUM]: "medium", [SOL]: "medium" },
					},
				],
			}),
		);
		const realRootId = "real-omp-root-" + crypto.randomUUID();
		const runtimeDir = path.join(process.env.HOME!, ".borg", "omp");
		const realPolicy = [
			path.join(checkout, "apps/cli/bin/borg"),
			"model",
			"policy",
			"--catalog",
			path.join(checkout, "apps/cli/tests/fixtures/model-preferences.json"),
			"--overlay",
			overlay,
			"--store",
			store,
			"--protocol",
			"2",
		];
		// Use a temporary HOME so sessions.json is isolated cleanly.
		const fakeHome = fs.mkdtempSync("/tmp/omp-fake-home-");
		cleanups.push(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
		fs.mkdirSync(path.join(fakeHome, ".borg", "omp"), { recursive: true });
		fs.writeFileSync(
			path.join(fakeHome, ".borg", "omp", "sessions.json"),
			JSON.stringify([{ modelId: DEEPSEEK, ompSessionFile: `/chat/date_${realRootId}.jsonl` }]),
		);
		void runtimeDir;
		const prevHome = Bun.env.HOME;
		Bun.env.HOME = fakeHome;
		cleanups.push(() => {
			Bun.env.HOME = prevHome;
		});

		const managedRoot = new ManagedRoot(realPolicy);
		managedRoot.hostExec = {
			isEnabled: true,
			capToken: "cap-real",
			async inventory() {
				return {
					type: "host_exec_reply",
					id: "inv-real",
					state: "offered",
					capToken: "cap-real",
					offers: [
						{
							harness: "antigravity",
							route: HELIUM,
							displayName: "Gemini Helium",
							levels: ["low", "medium", "high"],
							pool: AGY_POOL,
						},
					],
				};
			},
			async prepare() {
				return { type: "host_exec_reply", id: "prep-real", state: "prepared", ok: true };
			},
			async run() {
				return {
					type: "host_exec_reply",
					id: "run-real",
					state: "terminal",
					status: "completed",
					spendPossible: true,
					nativeSessionId: "agy-sess-1",
					rawStopReason: "end_turn",
					output: "Verified read-only review.",
					served: {
						route: HELIUM,
						level: "medium",
						pool: AGY_POOL,
						attestation: "runtime-readback",
						rawStopReason: "end_turn",
					},
				};
			},
			cancel() {},
		};
		managedRoot.attach(() => realRootId);
		cleanups.push(() => managedRoot.detach());
		const settings = Settings.isolated({ "task.perCallModel": "on" });
		const session = makeFakeSession(dir, settings, realRootId);
		const reviewerPolicy = {
			agentName: "reviewer",
			agent: { ...testAgent("reviewer"), tools: ["read", "grep"], source: "bundled" as const },
			effectiveAgent: { ...testAgent("reviewer"), tools: ["read", "grep"], source: "bundled" as const },
			schema: { source: "none", mode: "strict", outputSchemaOverridesAgent: false },
			isIsolated: false,
			mergeMode: "patch",
			applyChanges: true,
			enableLsp: false,
			enableIrc: false,
		} as any;

		const [prepared] = await prepareManagedSpawns({
			root: managedRoot,
			session,
			call: "call-real-1",
			specs: [
				{
					item: "0",
					request: { session, invocationKind: "task", assignment: "review", agent: "reviewer" },
					policy: reviewerPolicy,
				},
			],
			deps: { resolve: async () => reviewerPolicy, runHook: async (_r, p) => p },
		});
		expect(prepared!.authorization.kind).toBe("route");
		if (prepared!.authorization.kind === "route") {
			expect(prepared!.authorization.harness).toBe("antigravity");
			expect(prepared!.authorization.route).toBe(HELIUM);
			expect(prepared!.authorization.level).toBe("medium");
		}
		const result = await runHostExecAntigravitySubprocess({
			cwd: dir,
			agent: reviewerPolicy.agent,
			task: "Review",
			index: 0,
			id: "child-real-1",
			rootSessionId: realRootId,
			managedAuthorization: prepared!.authorization,
		} as any);
		const block = await finishManagedSpawn(prepared!, { spendPossible: true, result });
		expect(block?.state).toBe("verified");
	}, 20_000);

	it("classifies writer eligibility, forwards isolated worktree cwd, assigns plan-row child, and returns diffs", async () => {
		const mkPolicy = (name: string, tools: string[] | undefined, source: "bundled" | "user" = "bundled") =>
			testSubagentPolicy(name, tools, source);
		const taskPolicy = mkPolicy("task", undefined, "bundled");
		expect(nativeAgyModeForCandidate(taskPolicy)).toBe("read-write");
		expect(nativeAgyModeForCandidate(mkPolicy("custom-empty-tools", [], "user"))).toBeNull();
		expect(nativeAgyModeForCandidate(mkPolicy("reviewer", ["read", "grep"]))).toBe("read-only");
		expect(nativeAgyModeForCandidate(mkPolicy("custom-restricted", ["read", "edit"], "user"))).toBeNull();
		expect(nativeAgyModeForCandidate(mkPolicy("computer-use", ["read"]))).toBeNull();

		const dir = fs.mkdtempSync("/tmp/omp-host-writer-");
		const isoDir = fs.mkdtempSync("/tmp/omp-host-writer-iso-");
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		cleanups.push(() => fs.rmSync(isoDir, { recursive: true, force: true }));
		const settleScript = path.join(dir, "settle.js");
		fs.writeFileSync(
			settleScript,
			`
(async () => {
  const input = JSON.parse(await Bun.stdin.text());
  process.stdout.write(JSON.stringify({ protocol: 2, hold: input.hold, state: input.outcome === "refused-pre-spend" ? "released" : input.outcome, changed: true }));
})();`,
			{ mode: 0o755 },
		);
		const binScript = path.join(dir, "policy");
		fs.writeFileSync(binScript, `#!/bin/sh\nexec ${process.execPath} ${settleScript}\n`, { mode: 0o755 });
		const rootId = "root-writer-" + crypto.randomUUID();
		const root = new ManagedRoot([binScript, "--protocol", "2"]);
		let observedCwd = "";
		let observedPrompt = "";
		let observedReadOnly: boolean | undefined;
		root.hostExec = {
			isEnabled: true,
			capToken: "cap-writer",
			async inventory() {
				return { type: "host_exec_reply", id: "inv", state: "offered", capToken: "cap-writer", offers: [] };
			},
			async prepare() {
				return { type: "host_exec_reply", id: "prep", state: "prepared", ok: true };
			},
			async run(params, callbacks) {
				observedCwd = params.cwd;
				observedPrompt = params.prompt;
				observedReadOnly = params.readOnly;
				callbacks?.onStarted?.({
					type: "host_exec_reply",
					id: "run-w",
					state: "started",
					nativeSessionId: "agy-writer-sess-1",
					spendPossible: true,
				});
				return {
					type: "host_exec_reply",
					id: "run-w",
					state: "terminal",
					status: "completed",
					spendPossible: true,
					nativeSessionId: "agy-writer-sess-1",
					rawStopReason: "end_turn",
					output: '{"changed":true}',
					diffs: [{ path: path.join(isoDir, "a.txt"), oldText: "old\n", newText: "new\n" }],
					served: {
						route: HELIUM,
						level: "medium",
						pool: AGY_POOL,
						attestation: "runtime-readback",
						rawStopReason: "end_turn",
					},
				};
			},
			cancel() {},
		};
		root.attach(() => rootId);
		cleanups.push(() => root.detach());
		const binding = {
			cwd: dir,
			path: "README/Plans/p.md",
			phase: 1,
			digest: "a".repeat(64),
			generation: 1,
			ordinals: [1],
		};
		const auth = agyAuth({
			root: rootId,
			agent: "task",
			hostExec: { capToken: "cap-writer", requestKey: "rk-w1", readOnly: false },
		});
		const attempt = root.journal.beginAttempt({ binding, rows: [1], call: "call-1", item: "0", authorization: auth });
		const result = await runHostExecAntigravitySubprocess({
			cwd: dir,
			worktree: isoDir,
			agent: taskPolicy.agent,
			task: "Edit a.txt",
			outputSchema: { properties: { changed: { type: "boolean" } } },
			outputSchemaMode: "strict",
			index: 0,
			id: "child-writer-1",
			rootSessionId: rootId,
			managedAuthorization: { ...auth, journalAttempt: attempt.id },
			onFirstChatDispatch: () => root.journal.markSpent(attempt.id),
		} as any);
		expect(observedCwd).toBe(isoDir);
		const schemaText = observedPrompt.split("<output_schema>")[1]!.split("</output_schema>")[0]!.trim();
		expect(JSON.parse(schemaText.slice(schemaText.indexOf("{")))).toMatchObject({
			required: ["changed"],
			additionalProperties: false,
		});
		expect(result.structuredOutput).toMatchObject({ status: "valid", data: { changed: true } });
		expect(observedReadOnly).toBe(false);
		expect(result.hostExecDiffs).toEqual([{ path: path.join(isoDir, "a.txt"), oldText: "old\n", newText: "new\n" }]);
		expect(root.journal.attempt(attempt.id)?.child).toBe("agy-writer-sess-1");
		const block = await finishManagedSpawn(
			{
				authorization: { ...auth, journalAttempt: attempt.id },
				policy: taskPolicy,
				root,
				releaseRows: () => {},
				attempt,
			},
			{ spendPossible: true, result },
		);
		expect(block?.state).toBe("verified");
	});

	it("rejects synchronous output write errors and cancels already-prepared targets on bridge close", async () => {
		const emitted: any[] = [];
		const bridge = new RpcHostExecBridge(
			frame => {
				emitted.push(frame);
			},
			{ initiallyEnabled: true, capToken: "cap-close" },
		);
		const prepPromise = bridge.prepare({
			requestKey: "rk-prep-close",
			root: "root-1",
			call: "call-1",
			item: "0",
			attempt: 1,
			agent: "reviewer",
			route: HELIUM,
			level: "medium",
			pool: AGY_POOL,
			readOnly: true,
			cwd: "/tmp/ws",
		});
		const prepId = emitted[0].id;
		expect(bridge.handleReply({ type: "host_exec_reply", id: prepId, state: "prepared", ok: true })).toBe(true);
		await prepPromise;

		bridge.close("shutting down");
		expect(emitted.some(f => f.op === "cancel" && f.requestKey === "rk-prep-close")).toBe(true);

		const throwingBridge = new RpcHostExecBridge(
			() => {
				throw new Error("transport broken");
			},
			{ initiallyEnabled: true, capToken: "cap-throw" },
		);
		await expect(throwingBridge.inventory()).rejects.toThrow("transport broken");

		const cancelledRoIso: Array<{ targetId: string; requestKey?: string }> = [];
		const roIsoRoot = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		roIsoRoot.hostExec = {
			isEnabled: true,
			capToken: "cap",
			async inventory() {
				return { type: "host_exec_reply", id: "i", state: "offered", capToken: "cap", offers: [] };
			},
			async prepare() {
				return { type: "host_exec_reply", id: "p", state: "prepared", ok: true };
			},
			async run() {
				throw new Error("must not dispatch read-only isolated run");
			},
			cancel(targetId, requestKey) {
				cancelledRoIso.push({ targetId, requestKey });
			},
		};
		roIsoRoot.attach(() => "root-ro-iso");
		cleanups.push(() => roIsoRoot.detach());
		const preAborted = new AbortController();
		preAborted.abort();
		const preAbortRes = await runHostExecAntigravitySubprocess({
			cwd: "/tmp/ws",
			agent: { ...testAgent("reviewer"), tools: ["read"] },
			task: "Check",
			index: 0,
			id: "c-pre-abort",
			rootSessionId: "root-ro-iso",
			signal: preAborted.signal,
			managedAuthorization: agyAuth({
				root: "root-ro-iso",
				hostExec: { capToken: "cap", requestKey: "rk-abort", readOnly: true },
			}),
		} as any);
		expect(preAbortRes.aborted).toBe(true);
		expect(cancelledRoIso).toEqual([{ targetId: "rk-abort", requestKey: "rk-abort" }]);

		const roIsoRes = await runHostExecAntigravitySubprocess({
			cwd: "/tmp/ws",
			worktree: "/tmp/ws-iso",
			agent: { ...testAgent("reviewer"), tools: ["read"] },
			task: "Check",
			index: 0,
			id: "c-ro-iso",
			rootSessionId: "root-ro-iso",
			managedAuthorization: agyAuth({
				root: "root-ro-iso",
				hostExec: { capToken: "cap", requestKey: "rk", readOnly: true },
			}),
		} as any);
		expect(roIsoRes.exitCode).toBe(1);
		expect(roIsoRes.error).toContain("Isolated worktrees are not supported for read-only");
		expect(cancelledRoIso.at(-1)).toEqual({ targetId: "rk", requestKey: "rk" });

		// Pre-aborted bridge.run cancels the prepared target and clears it before close().
		const abortEmitted: RpcHostExecRequest[] = [];
		const abortBridge = new RpcHostExecBridge(frame => abortEmitted.push(frame), {
			initiallyEnabled: true,
			capToken: "cap-abort",
		});
		const prepAbortPromise = abortBridge.prepare({
			requestKey: "rk-prep-abort",
			root: "root-1",
			call: "call-1",
			item: "0",
			attempt: 1,
			agent: "reviewer",
			route: HELIUM,
			level: "medium",
			pool: AGY_POOL,
			readOnly: true,
			cwd: "/tmp/ws",
		});
		abortBridge.handleReply({ type: "host_exec_reply", id: abortEmitted[0]!.id, state: "prepared", ok: true });
		await prepAbortPromise;
		const runAbort = new AbortController();
		runAbort.abort();
		await expect(
			abortBridge.run(
				{
					requestKey: "rk-prep-abort",
					childId: "c-abort",
					root: "root-1",
					call: "call-1",
					item: "0",
					attempt: 1,
					agent: "reviewer",
					route: HELIUM,
					level: "medium",
					pool: AGY_POOL,
					readOnly: true,
					cwd: "/tmp/ws",
					prompt: "check",
				},
				undefined,
				runAbort.signal,
			),
		).rejects.toThrow(/aborted before dispatch/);
		expect(abortEmitted.filter(f => f.op === "cancel")).toMatchObject([
			{ op: "cancel", targetId: "rk-prep-abort", requestKey: "rk-prep-abort" },
		]);
		abortBridge.close("done");
		expect(abortEmitted.filter(f => f.op === "cancel")).toHaveLength(1);

		// Synchronous cancel transport throw does not escape or prevent abort rejection.
		let throwOnCancel = false;
		const cancelThrowBridge = new RpcHostExecBridge(
			frame => {
				if (throwOnCancel && frame.op === "cancel") throw new Error("cancel transport broke");
			},
			{ initiallyEnabled: true, capToken: "cap-cthrow" },
		);
		const ctAbort = new AbortController();
		const ctPromise = cancelThrowBridge.run(
			{
				requestKey: "rk-ct",
				childId: "c-ct",
				root: "root-1",
				call: "call-1",
				item: "0",
				attempt: 1,
				agent: "reviewer",
				route: HELIUM,
				level: "medium",
				pool: AGY_POOL,
				readOnly: true,
				cwd: "/tmp/ws",
				prompt: "check",
			},
			undefined,
			ctAbort.signal,
		);
		throwOnCancel = true;
		expect(() => ctAbort.abort()).not.toThrow();
		await expect(ctPromise).rejects.toThrow(/aborted/);
	});
});

describe("before-prompt AGY review replacement and protected negatives", () => {
	async function setupRealAgyPolicyFixture(
		tiers: string[],
		onRun: (params: RpcHostExecRunParams, callbacks?: HostExecRunCallbacks) => Promise<RpcHostExecTerminalReply>,
	) {
		if (!checkout) throw new Error("BORG_POLICY_CHECKOUT is required");
		const dir = fs.mkdtempSync("/tmp/omp-agy-review-replace-");
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const fakeHome = path.join(dir, "home");
		fs.mkdirSync(path.join(fakeHome, ".borg", "omp"), { recursive: true });
		const rootId = "agy-review-root-" + crypto.randomUUID();
		fs.writeFileSync(
			path.join(fakeHome, ".borg", "omp", "sessions.json"),
			JSON.stringify([{ modelId: DEEPSEEK, ompSessionFile: `/chat/date_${rootId}.jsonl` }]),
		);
		const prevHome = Bun.env.HOME;
		Bun.env.HOME = fakeHome;
		cleanups.push(() => {
			if (prevHome === undefined) delete Bun.env.HOME;
			else Bun.env.HOME = prevHome;
		});

		const store = path.join(dir, "routing.sqlite");
		const overlay = path.join(dir, "board.json");
		fs.writeFileSync(
			overlay,
			JSON.stringify({
				version: 2,
				tasks: [
					{
						id: "reviews",
						boardRevision: "plan-107a-p2",
						tiers: { B: tiers },
						efforts: Object.fromEntries(tiers.map(route => [route, "medium"])),
					},
				],
			}),
		);
		const policy = [
			path.join(checkout, "apps/cli/bin/borg"),
			"model",
			"policy",
			"--catalog",
			path.join(checkout, "apps/cli/tests/fixtures/model-preferences.json"),
			"--overlay",
			overlay,
			"--store",
			store,
			"--protocol",
			"2",
		];
		const preparedCalls: Array<{ requestKey: string; route: string; attempt: number }> = [];
		const runCalls: Array<{ requestKey: string; route: string; attempt: number }> = [];
		const root = new ManagedRoot(policy);
		root.hostExec = {
			isEnabled: true,
			capToken: "cap-rev-replace",
			async inventory() {
				return {
					type: "host_exec_reply",
					id: "inv-rev",
					state: "offered",
					capToken: "cap-rev-replace",
					offers: [
						{
							harness: "antigravity",
							route: HELIUM,
							displayName: "Gemini Helium",
							levels: ["low", "medium", "high"],
							pool: AGY_POOL,
						},
						{
							harness: "antigravity",
							route: NEON,
							displayName: "Gemini 4 Neon",
							levels: ["low", "medium", "high"],
							pool: AGY_POOL,
						},
					],
				};
			},
			async prepare(params) {
				preparedCalls.push({ requestKey: params.requestKey, route: params.route, attempt: params.attempt });
				return { type: "host_exec_reply", id: `prep-${params.attempt}`, state: "prepared", ok: true };
			},
			async run(params, callbacks) {
				runCalls.push({ requestKey: params.requestKey, route: params.route, attempt: params.attempt });
				return onRun(params, callbacks);
			},
			cancel() {},
		};
		root.attach(() => rootId);
		cleanups.push(() => root.detach());

		const auth = await AuthStorage.create(path.join(dir, "auth.db"));
		cleanups.push(() => auth.close());
		vi.spyOn(auth.keys, "prefetchUsage").mockResolvedValue(undefined);
		const modelRegistry = new ModelRegistry(auth);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		const activeModel = deepseekModel();

		const settings = Settings.isolated({ "task.perCallModel": "on" });
		const reviewerAgent = { ...testAgent("reviewer"), tools: ["read", "grep"] };
		const taskAgent = testAgent("task");
		const session = taskSession(undefined, {
			cwd: dir,
			settings,
			getRootSessionId: () => rootId,
			getSessionId: () => rootId,
			getActiveModel: () => activeModel,
			getActiveModelString: () => DEEPSEEK,
			discoverAgents: async () => ({ agents: [reviewerAgent, taskAgent] }),
			modelRegistry,
		});
		return { dir, store, rootId, root, session, settings, reviewerAgent, taskAgent, preparedCalls, runCalls };
	}

	it.skipIf(!checkout)(
		"substitutes a confirmed before-prompt AGY review refusal through settle, re-prepare, and real second executor attempt",
		async () => {
			const f = await setupRealAgyPolicyFixture([HELIUM, NEON], async (params, callbacks) => {
				if (params.route === HELIUM) {
					return {
						type: "host_exec_reply",
						id: "run-1",
						state: "terminal",
						status: "failed",
						spendPossible: false,
						error: "Selected model not available before prompt.",
						preSpendUnavailable: true,
						unavailableReason: "review model unavailable",
					};
				}
				callbacks?.onStarted?.({
					type: "host_exec_reply",
					id: "run-2",
					state: "started",
					nativeSessionId: "agy-neon-sess-2",
					spendPossible: true,
				});
				return {
					type: "host_exec_reply",
					id: "run-2",
					state: "terminal",
					status: "completed",
					spendPossible: true,
					nativeSessionId: "agy-neon-sess-2",
					rawStopReason: "end_turn",
					output: "Second review route verified cleanly.",
					served: {
						route: NEON,
						level: "medium",
						pool: AGY_POOL,
						attestation: "runtime-readback",
						rawStopReason: "end_turn",
					},
				};
			});

			const done = await runStructuredSubagent({
				session: f.session,
				invocationKind: "task",
				agent: "reviewer",
				assignment: "Audit this change.",
				parentToolCallId: "call-agy-sub-1",
			});

			expect(f.preparedCalls).toHaveLength(2);
			const [firstPrep, secondPrep] = f.preparedCalls;
			expect(firstPrep).toMatchObject({ route: HELIUM, attempt: 1 });
			expect(secondPrep).toMatchObject({ route: NEON, attempt: 2 });
			expect(secondPrep?.requestKey).not.toBe(firstPrep?.requestKey);

			expect(f.runCalls).toHaveLength(2);
			expect(f.runCalls.map(c => [c.route, c.attempt])).toEqual([
				[HELIUM, 1],
				[NEON, 2],
			]);
			expect(done.result.exitCode).toBe(0);
			expect(done.result.output).toBe("Second review route verified cleanly.");
			expect(done.result.managed?.state).toBe("verified");
			expect(done.result.managed?.chosen.route).toBe(NEON);
			expect(done.result.managed?.served?.route).toBe(NEON);
			expect(done.result.managed?.reason).toContain("review model unavailable");
			expect(done.result.managed?.preSpendUnavailable).toBeUndefined();

			const db = new Database(f.store, { readonly: true });
			try {
				const holds = db
					.query<{ attempt: number; route: string; state: string; pre_spend_unavailable: number }, []>(
						"SELECT attempt, route, state, pre_spend_unavailable FROM holds ORDER BY attempt",
					)
					.all();
				expect(holds).toEqual([
					{ attempt: 1, route: HELIUM, state: "released", pre_spend_unavailable: 1 },
					{ attempt: 2, route: NEON, state: "spent", pre_spend_unavailable: 0 },
				]);
				const cooldowns = db
					.query<{ route: string; reason: string }, []>(
						"SELECT route, reason FROM review_cooldowns ORDER BY route",
					)
					.all();
				expect(cooldowns).toEqual([{ route: HELIUM, reason: "model unavailable" }]);
			} finally {
				db.close();
			}
		},
		20_000,
	);

	it.skipIf(!checkout)(
		"exhausts all confirmed pre-spend AGY review routes without cycling and surfaces preSpendUnavailable on the final block",
		async () => {
			const f = await setupRealAgyPolicyFixture([HELIUM, NEON], async params => {
				const reason = params.route === HELIUM ? "review model unavailable" : "review quota exhausted";
				return {
					type: "host_exec_reply",
					id: `run-${params.attempt}`,
					state: "terminal",
					status: "failed",
					spendPossible: false,
					error: `Unavailable: ${reason}`,
					preSpendUnavailable: true,
					unavailableReason: reason,
				};
			});

			const done = await runStructuredSubagent({
				session: f.session,
				invocationKind: "task",
				agent: "reviewer",
				assignment: "Audit this change.",
				parentToolCallId: "call-agy-exhaust-1",
			});

			expect(f.runCalls.map(c => [c.route, c.attempt])).toEqual([
				[HELIUM, 1],
				[NEON, 2],
			]);
			expect(done.result.exitCode).toBe(1);
			expect(done.result.managed?.state).toBe("failed");
			expect(done.result.managed?.spendPossible).toBe(false);
			expect(done.result.managed?.preSpendUnavailable).toBe(true);
			expect(done.result.managed?.unavailableReason).toBe("review quota exhausted");

			const db = new Database(f.store, { readonly: true });
			try {
				const holds = db
					.query<{ attempt: number; route: string; state: string; pre_spend_unavailable: number }, []>(
						"SELECT attempt, route, state, pre_spend_unavailable FROM holds ORDER BY attempt",
					)
					.all();
				expect(holds).toEqual([
					{ attempt: 1, route: HELIUM, state: "released", pre_spend_unavailable: 1 },
					{ attempt: 2, route: NEON, state: "released", pre_spend_unavailable: 1 },
				]);
				const cooldowns = db
					.query<{ route: string; reason: string }, []>(
						"SELECT route, reason FROM review_cooldowns ORDER BY route",
					)
					.all();
				expect(cooldowns).toEqual([
					{ route: NEON, reason: "quota exhausted" },
					{ route: HELIUM, reason: "model unavailable" },
				]);
			} finally {
				db.close();
			}
		},
		20_000,
	);

	it.skipIf(!checkout)(
		"never substitutes or cools down on post-spend, started-dispatch, usage/served, cancelled, or untyped AGY failures",
		async () => {
			const cases: Array<{
				name: string;
				reply: RpcHostExecTerminalReply;
				fireStarted?: boolean;
				expectedHoldState: "spent" | "released";
			}> = [
				{
					name: "post-spend spoofed preSpendUnavailable",
					reply: {
						type: "host_exec_reply",
						id: "r-post",
						state: "terminal",
						status: "failed",
						spendPossible: true,
						error: "failed after prompt",
						preSpendUnavailable: true,
						unavailableReason: "review quota exhausted",
					},
					expectedHoldState: "spent",
				},
				{
					name: "onStarted spendPossible before terminal spendPossible=false",
					fireStarted: true,
					reply: {
						type: "host_exec_reply",
						id: "r-started",
						state: "terminal",
						status: "failed",
						spendPossible: false,
						error: "failed after start",
						preSpendUnavailable: true,
						unavailableReason: "review model unavailable",
					},
					expectedHoldState: "spent",
				},
				{
					name: "non-zero usage on spendPossible=false",
					reply: {
						type: "host_exec_reply",
						id: "r-usage",
						state: "terminal",
						status: "failed",
						spendPossible: false,
						error: "failed with usage",
						usage: { requests: 1, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
						preSpendUnavailable: true,
						unavailableReason: "review model unavailable",
					},
					expectedHoldState: "released",
				},
				{
					name: "served evidence on spendPossible=false",
					reply: {
						type: "host_exec_reply",
						id: "r-served",
						state: "terminal",
						status: "failed",
						spendPossible: false,
						error: "failed with served",
						served: {
							route: HELIUM,
							level: "medium",
							pool: AGY_POOL,
							attestation: "runtime-readback",
							rawStopReason: "end_turn",
						},
						preSpendUnavailable: true,
						unavailableReason: "review model unavailable",
					},
					expectedHoldState: "released",
				},
				{
					name: "cancelled terminal",
					reply: {
						type: "host_exec_reply",
						id: "r-cancel",
						state: "terminal",
						status: "cancelled",
						spendPossible: false,
						error: "cancelled",
						preSpendUnavailable: true,
						unavailableReason: "review CLI unavailable",
					},
					expectedHoldState: "released",
				},
				{
					name: "untyped rate-limited reason",
					reply: {
						type: "host_exec_reply",
						id: "r-untyped",
						state: "terminal",
						status: "failed",
						spendPossible: false,
						error: "transient 429",
						preSpendUnavailable: true,
						unavailableReason: "rate-limited",
					},
					expectedHoldState: "released",
				},
				{
					name: "missing unavailableReason",
					reply: {
						type: "host_exec_reply",
						id: "r-missing",
						state: "terminal",
						status: "failed",
						spendPossible: false,
						error: "unknown error",
						preSpendUnavailable: true,
					},
					expectedHoldState: "released",
				},
			];

			for (const [idx, tc] of cases.entries()) {
				const f = await setupRealAgyPolicyFixture([HELIUM, NEON], async (_params, callbacks) => {
					if (tc.fireStarted) {
						callbacks?.onStarted?.({
							type: "host_exec_reply",
							id: "s-1",
							state: "started",
							nativeSessionId: "agy-started-1",
							spendPossible: true,
						});
					}
					return tc.reply;
				});

				const done = await runStructuredSubagent({
					session: f.session,
					invocationKind: "task",
					agent: "reviewer",
					assignment: `Negative case: ${tc.name}`,
					parentToolCallId: `call-neg-${idx}`,
				});

				expect(f.runCalls).toHaveLength(1);
				expect(done.result.managed?.preSpendUnavailable).toBeUndefined();
				expect(done.result.managed?.unavailableReason).toBeUndefined();

				const db = new Database(f.store, { readonly: true });
				try {
					const holds = db
						.query<{ attempt: number; state: string; pre_spend_unavailable: number }, []>(
							"SELECT attempt, state, pre_spend_unavailable FROM holds ORDER BY attempt",
						)
						.all();
					expect(holds).toEqual([{ attempt: 1, state: tc.expectedHoldState, pre_spend_unavailable: 0 }]);
					expect(db.query("SELECT * FROM review_cooldowns").all()).toEqual([]);
				} finally {
					db.close();
				}
			}
		},
		30_000,
	);

	it("rejects untyped rate-limited review replacement, blocks AGY on OMP send gate, and keeps non-review finish behavior", async () => {
		const replaceCalled = vi.fn<(signal: AbortSignal) => Promise<PreparedManagedSpawn>>();
		const root = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		const reviewAuth = agyAuth({
			harness: "omp",
			route: SOL,
			hostExec: undefined,
			reviewRetry: { digest: "a".repeat(64), tiers: ["B"] },
			decision: { class: "reviews", tier: "B", reason: "rank" },
		});
		await expect(
			replaceRejectedSpawn(
				{
					authorization: reviewAuth,
					policy: testSubagentPolicy("reviewer", ["read", "grep"]),
					root,
					releaseRows: () => {},
					replace: replaceCalled,
				},
				"child-1",
				"rate-limited",
				new AbortController().signal,
			),
		).rejects.toThrow(/confirmed pre-spend unavailability reason/);
		expect(replaceCalled).not.toHaveBeenCalled();

		// Cross-harness: OMP send gate never accepts an antigravity grant on checkRequest or replace.
		const dir = fs.mkdtempSync("/tmp/omp-non-review-settle-");
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		cleanups.push(() => authStorage.close());
		const settings = Settings.isolated({});
		const agyGate = new ManagedSessionGate(agyAuth(), settings);
		expect(() => agyGate.checkRequest(deepseekModel(), undefined)).toThrow(/OMP send gate/);
		const scope = new SessionAccountPoolScope(authStorage, {}, "test-session");
		const ompGate = new ManagedSessionGate(reviewAuth, settings, undefined, scope);
		expect(() =>
			ompGate.replace(
				agyAuth({
					call: reviewAuth.call,
					item: reviewAuth.item,
					root: reviewAuth.root,
					agent: reviewAuth.agent,
					attempt: 2,
					reviewRetry: reviewAuth.reviewRetry,
				}),
				() => {},
			),
		).toThrow(/Invalid managed attempt transition/);

		// Ordinary non-review (`task`) item never forwards preSpendUnavailable in finishManagedSpawn.
		const opsFile = path.join(dir, "ops.jsonl");
		const policyScript = path.join(dir, "policy.js");
		fs.writeFileSync(
			policyScript,
			`
const fs = require("node:fs");
(async () => {
  const input = JSON.parse(await Bun.stdin.text());
  fs.appendFileSync(${JSON.stringify(opsFile)}, JSON.stringify(input) + "\\n");
  process.stdout.write(JSON.stringify({ protocol: 2, hold: input.hold, state: "released", changed: true }));
})();`,
			{ mode: 0o755 },
		);
		const binScript = path.join(dir, "policy");
		fs.writeFileSync(binScript, `#!/bin/sh\nexec ${process.execPath} ${policyScript}\n`, { mode: 0o755 });
		const taskRoot = new ManagedRoot([binScript, "--protocol", "2"]);
		const taskAuth = agyAuth({
			agent: "task",
			decision: { class: "software-engineering", tier: "A", reason: "rank" },
		});
		const block = await finishManagedSpawn(
			{
				authorization: taskAuth,
				policy: testSubagentPolicy("task"),
				root: taskRoot,
				releaseRows: () => {},
			},
			{
				spendPossible: false,
				result: {
					exitCode: 1,
					aborted: false,
					error: "unavailable",
					requests: 0,
					usage: undefined,
					managedEvidence: {
						sessionId: "",
						served: null,
						preSpendUnavailable: true,
						unavailableReason: "review model unavailable",
					},
				},
			},
		);
		expect(block?.state).toBe("failed");
		expect(block?.preSpendUnavailable).toBeUndefined();
		expect(block?.unavailableReason).toBeUndefined();
		const ops = fs
			.readFileSync(opsFile, "utf8")
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(ops).toEqual([
			{ protocol: 2, op: "settle", hold: "hold-1", outcome: "refused-pre-spend", notLaunched: true },
		]);
	});
});
