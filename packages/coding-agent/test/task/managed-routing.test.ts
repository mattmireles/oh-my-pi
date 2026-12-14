/**
 * Plan 079 managed subagent routing: the frozen adversarial transport suite and
 * the engine obligations of contract §3 (+ amendment B1).
 *
 * Every child runs through the real executor and `createAgentSession` on
 * scripted mock providers; `MockModel.calls` counts each provider send attempt
 * beneath the session's retry wrappers, so "0 sends" means no request reached
 * any provider. The routing policy is a fake executable speaking the §2 JSON
 * protocol (never the real Borg CLI); it logs every operation it receives.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { OAuthCredential } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSkillPromptMessage, renderSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { dispatchRpcSkillPrompt, type RpcSkillCommandSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import {
	cfgTaskEnableEffort,
	cfgTaskMaxEffort,
	cfgTaskSteps,
	cfgTaskStructured,
} from "@oh-my-pi/pi-coding-agent/task/settings";
import { runSubagentFollowUpTurn, runSubprocess, subagentRunRequest } from "@oh-my-pi/pi-coding-agent/task/executor";
import { evalToolsEnabled } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { managedPolicyLimits } from "@oh-my-pi/pi-coding-agent/task/managed/policy";
import {
	adoptManagedRoot,
	armManagedRootForSkill,
	ManagedRoot,
	managedRootById,
} from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { managedChildSessionOptions } from "@oh-my-pi/pi-coding-agent/task/managed/session";
import type { ManagedRouteAuthorization } from "@oh-my-pi/pi-coding-agent/task/managed/types";
import { reauthorizeManagedSubagent, runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { type AgentDefinition, getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	executorOptions,
	mockDiscovery,
	openMockSession,
	taskSession,
	taskText,
	testAgent,
} from "../helpers/Ucodingagen10";

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const ASTRA = "openai-codex/gpt-6-astra";
const SOL = "openai-codex/gpt-6-sol";

/** What the fake policy does with each operation. */
interface FakePolicy {
	/** Route per agent (or `*`) for decisions; default: the item's first offer. */
	pick?: Record<string, string>;
	/** Level per agent (or `*`); default: the item's effort when offered, else `medium`, else the first level. */
	level?: Record<string, string>;
	refuse?: string;
	exit?: number;
	garbage?: boolean;
	/** Every operation sleeps this long before answering. */
	sleepMs?: number;
	/** The first dispatch commits its reservation, then sleeps this long. */
	sleepFirstMs?: number;
	/** Decisions name an offer id the engine never issued. */
	foreign?: boolean;
	/** Answer of `op: "phase"`. */
	phase?: unknown;
}

const FAKE_POLICY = `
const fs = require("node:fs");
const [configPath, dir] = process.argv.slice(2);
const logPath = dir + "/ops.jsonl";
const reservationsPath = dir + "/reservations.json";
(async () => {
	const input = JSON.parse(await Bun.stdin.text());
	const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
	fs.appendFileSync(logPath, JSON.stringify(input) + "\\n");
	if (config.exit) process.exit(config.exit);
	if (config.garbage) { process.stdout.write("not json"); return; }
	if (config.sleepMs) await Bun.sleep(config.sleepMs);
	const reply = value => process.stdout.write(JSON.stringify(value));
	if (input.op === "phase") return reply(config.phase ?? { refused: { reason: "no plan" } });
	if (input.op === "settle") return reply({ state: input.outcome, changed: true });
	if (config.refuse) return reply({ refused: { reason: config.refuse } });
	const reservations = fs.existsSync(reservationsPath) ? JSON.parse(fs.readFileSync(reservationsPath, "utf8")) : {};
	const key = [input.root, input.call, input.attempt].join("|");
	if (reservations[key]) return reply(reservations[key]);
	const decisions = [];
	for (const item of input.items) {
		const offers = input.agents[item.agent].offers;
		const want = item.pin ?? config.pick?.[item.agent] ?? config.pick?.["*"];
		const offer = want ? offers.find(candidate => candidate.route === want) : offers[0];
		if (!offer) return reply({ refused: { reason: "no eligible route for " + item.agent + (item.pin ? " (pin " + item.pin + ")" : "") } });
		const wanted = config.level?.[item.agent] ?? config.level?.["*"];
		const level = offer.levels.length === 0 ? undefined
			: wanted ?? (item.effort && offer.levels.includes(item.effort) ? item.effort : offer.levels.includes("medium") ? "medium" : offer.levels[0]);
		const holds = (item.rows ?? [0]).map(row => "h-" + input.call + "-" + item.item + "-" + row);
		decisions.push({ item: item.item, offer: config.foreign ? "forged-offer" : offer.offer, route: offer.route, level, pool: offer.pool, holds, reason: "board-order" });
	}
	const answer = { decisions };
	reservations[key] = answer;
	fs.writeFileSync(reservationsPath, JSON.stringify(reservations));
	if (config.sleepFirstMs && !fs.existsSync(dir + "/slept")) {
		fs.writeFileSync(dir + "/slept", "1");
		await Bun.sleep(config.sleepFirstMs);
	}
	reply(answer);
})();
`;

interface PolicyOp {
	op: string;
	root?: string;
	call?: string;
	attempt?: number;
	items?: Array<{ item: string; agent: string; rows?: number[]; pin?: string; effort?: string }>;
	agents?: Record<string, { offers: Array<{ offer: string; route: string; levels: string[]; pool: string | null }> }>;
	binding?: { cwd: string; unclaimedRows: number[] } | null;
	hold?: string;
	outcome?: string;
}

const cleanups: (() => Promise<void> | void)[] = [];
let sequence = 0;

afterEach(async () => {
	vi.restoreAllMocks();
	for (const ref of AgentRegistry.global().list()) {
		await ref.session?.dispose?.();
		AgentRegistry.global().unregister(ref.id);
	}
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

function routeModel(route: string, responses?: MockResponse[], efforts = [Effort.Low, Effort.Medium, Effort.High]) {
	const [provider, id] = route.split("/") as [string, string];
	return Object.assign(
		createMockModel({ id, provider, reasoning: true, responses, handler: () => ({ content: ["Done."] }) }),
		{ thinking: { mode: "effort", efforts: [...efforts] } satisfies ThinkingConfig },
	);
}

async function writePolicy(dir: TempDir, config: FakePolicy): Promise<{ argv: string[]; configPath: string }> {
	const script = dir.join("fake-policy.js");
	const configPath = dir.join("policy-config.json");
	const wrapper = dir.join("borg-policy");
	await Bun.write(script, FAKE_POLICY);
	await Bun.write(configPath, JSON.stringify(config));
	await Bun.write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await fs.chmod(wrapper, 0o755);
	return { argv: [wrapper, configPath, dir.path()], configPath };
}

interface Harness {
	dir: TempDir;
	root: ManagedRoot | undefined;
	rootId: string;
	session: ToolSession;
	auth: AuthStorage;
	registry: ModelRegistry;
	settings: Settings;
	agents: AgentDefinition[];
	ops(op?: string): Promise<PolicyOp[]>;
	reservations(): Promise<Record<string, unknown>>;
	setPolicy(config: FakePolicy): Promise<void>;
	runTask(tasks: Array<Partial<TaskParams> & { name: string }>): Promise<{ text: string; isError: boolean }>;
}

const AGENTS: AgentDefinition[] = [
	{ ...testAgent("task"), tools: ["read"] },
	{ ...testAgent("reviewer"), tools: ["read"] },
	{ ...testAgent("security-reviewer"), tools: ["read"] },
	{ ...testAgent("scout"), tools: ["read"] },
	{ ...testAgent("sonic"), tools: ["read"] },
	{ ...testAgent("computer-use"), tools: ["read"], source: "user", model: [SOL] },
];

async function harness(options: {
	parent: MockModel;
	models: MockModel[];
	policy?: FakePolicy;
	policyArgv?: readonly string[];
	managed?: boolean;
	settings?: Record<string, unknown>;
	hook?: (event: { agent: string; patterns: string[] }) => unknown;
	sessionAgents?: AgentDefinition[];
	depth?: number;
	rootId?: string;
	setup?: (auth: AuthStorage) => Promise<void>;
}): Promise<Harness> {
	const run = ++sequence;
	const sourceId = `managed-routing-${run}`;
	const dir = await TempDir.create("omp-managed-routing-");
	const auth = await AuthStorage.create(":memory:", { usagePoolKeyPath: dir.join("usage-pool.key") });
	registerMockApi(sourceId);
	const all = [options.parent, ...options.models];
	for (const provider of new Set(all.map(model => model.provider))) auth.keys.setRuntime(provider, "test-key");
	await options.setup?.(auth);
	const registry = new ModelRegistry(auth, dir.join("models.yml"));
	vi.spyOn(registry, "getAvailable").mockImplementation(() => all);
	vi.spyOn(registry, "getAll").mockImplementation(() => all);
	const find = registry.find.bind(registry);
	vi.spyOn(registry, "find").mockImplementation(
		(provider, id) => all.find(model => model.provider === provider && model.id === id) ?? find(provider, id),
	);
	const settings = Settings.isolated({
		"task.perCallModel": "on",
		"task.batch": true,
		"task.isolation.enabled": false,
		"task.maxRecursionDepth": 3,
		"task.workerThreads": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		modelRoles: Object.fromEntries(
			options.models.map((model, index) => [`grant${index}`, `${model.provider}/${model.id}`]),
		),
		...options.settings,
	});
	const { argv } = options.policyArgv ? { argv: options.policyArgv } : await writePolicy(dir, options.policy ?? {});
	const rootId = options.rootId ?? `root-${run}`;
	const managed = options.managed !== false;
	const root = managed ? new ManagedRoot(argv) : undefined;
	root?.attach(() => rootId);
	const depth = options.depth ?? 0;
	const cwd = dir.join("worktree");
	await fs.mkdir(cwd, { recursive: true });
	const agents = [...AGENTS];
	mockDiscovery(agents);
	const session = taskSession(undefined, {
		cwd,
		settings,
		authStorage: auth,
		modelRegistry: registry,
		getActiveModel: () => options.parent,
		getActiveModelString: () => `${options.parent.provider}/${options.parent.id}`,
		getSessionId: () => (depth === 0 ? rootId : `child-of-${rootId}`),
		getRootSessionId: () => (depth === 0 ? undefined : rootId),
		taskDepth: depth,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => options.sessionAgents ?? [],
		emitBeforeSubagentSpawn: options.hook ? async (event: never) => options.hook?.(event) : undefined,
	});
	cleanups.push(async () => {
		root?.detach();
		unregisterCustomApis(sourceId);
		auth.close();
		await dir.remove();
	});
	let calls = 0;
	return {
		dir,
		root,
		rootId,
		session,
		auth,
		registry,
		settings,
		agents,
		ops: async op => {
			const text = await Bun.file(dir.join("ops.jsonl"))
				.text()
				.catch(() => "");
			const all = text
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as PolicyOp);
			return op ? all.filter(entry => entry.op === op) : all;
		},
		reservations: async () => Bun.file(dir.join("reservations.json")).json(),
		setPolicy: async config => {
			await Bun.write(dir.join("policy-config.json"), JSON.stringify(config));
		},
		runTask: async tasks => {
			const tool = TaskTool.withAgents(session, agents);
			const result = await tool.execute(`call-${run}-${++calls}`, {
				context: "Shared context.",
				tasks: tasks.map(task => ({ solutionSpace: "one fix", task: "Answer briefly.", ...task })),
			} as TaskParams);
			return { text: taskText(result), isError: result.isError === true };
		},
	};
}

/**
 * Settlements are fire-and-forget after a run; wait for them to reach the policy. They land in a
 * separate process's log file, so there is no in-process signal to await: poll it, bounded.
 */
async function settledHolds(h: Harness, count: number): Promise<PolicyOp[]> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const settles = await h.ops("settle");
		if (settles.length >= count || Date.now() > deadline) return settles;
		await Bun.sleep(25);
	}
}

const sends = (...models: MockModel[]) => models.reduce((total, model) => total + model.calls.length, 0);
const reasoningOf = (model: MockModel) => model.calls.map(call => call.options?.reasoning);

describe("frozen adversarial transport suite (B1 item 12)", () => {
	it("A and B both approved, policy picks A, a spawn hook substitutes B: 0 sends", async () => {
		const parent = routeModel(OPUS);
		const a = routeModel(SONNET);
		const b = routeModel(SOL);
		const h = await harness({
			parent,
			models: [a, b],
			policy: { pick: { task: SONNET } },
			hook: () => ({ model: SOL }),
		});
		const result = await h.runTask([{ name: "Substituted" }]);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("substituted");
		expect(sends(parent, a, b)).toBe(0);
		const settles = await settledHolds(h, 1);
		expect(settles.map(op => op.outcome)).toEqual(["refused-pre-spend"]);
	});

	it("a second item refuses after the first is prepared: nothing starts, 0 sends", async () => {
		const parent = routeModel(OPUS);
		const a = routeModel(SONNET);
		const h = await harness({
			parent,
			models: [a],
			policy: { pick: { "*": SONNET } },
			hook: event => (event.agent === "reviewer" ? { block: true, reason: "second item refused" } : undefined),
		});
		const result = await h.runTask([{ name: "First" }, { name: "Second", agent: "reviewer" }]);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("second item refused");
		expect(sends(parent, a)).toBe(0);
		expect(await h.ops("dispatch")).toHaveLength(1);
		const settles = await settledHolds(h, 2);
		expect(settles.map(op => op.outcome)).toEqual(["refused-pre-spend", "refused-pre-spend"]);
	});

	describe("strict credential binding", () => {
		const PROVIDER = "unit-oauth";
		const CHILD = `${PROVIDER}/claude-sonnet-5-5`;
		// The fake policy picks the route's first offer: account a's pool (storage order).
		const policy: FakePolicy = { pick: { task: CHILD } };
		const account = (suffix: string): OAuthCredential => ({
			type: "oauth",
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 3_600_000,
			accountId: `acc-${suffix}`,
			email: `${suffix}@example.com`,
		});
		const exchanged: string[] = [];
		function spyExchange() {
			exchanged.length = 0;
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
				const credential = credentials[provider];
				if (credential) exchanged.push(credential.access);
				return credential ? { newCredentials: credential, apiKey: credential.access } : null;
			});
		}

		it("serves the scheduled account only", async () => {
			spyExchange();
			const parent = routeModel(OPUS);
			const child = routeModel(CHILD);
			const h = await harness({
				parent,
				models: [child],
				policy,
				setup: async auth => {
					await auth.credentials.set(PROVIDER, [account("a"), account("b")]);
				},
			});
			const result = await h.runTask([{ name: "Bound" }]);
			expect(result.isError).toBe(false);
			const offers = (await h.ops("dispatch"))[0]!.agents!.task!.offers.filter(offer =>
				offer.route.startsWith(PROVIDER),
			);
			// Two subscriptions selling one model stay two offers, each its own opaque pool.
			expect(offers).toHaveLength(2);
			expect(new Set(offers.map(offer => offer.pool)).size).toBe(2);
			expect(child.calls.map(call => call.options?.apiKey)).toEqual(["access-a"]);
		});

		it("selected account vanishes, sibling and static key available: 0 substitute sends", async () => {
			spyExchange();
			const parent = routeModel(OPUS);
			const child = routeModel(CHILD);
			let auth: AuthStorage | undefined;
			const h = await harness({
				parent,
				models: [child],
				policy,
				setup: async storage => {
					auth = storage;
					await storage.credentials.set(PROVIDER, [account("a"), account("b")]);
				},
				// After the policy reserved account a's pool, account a is removed.
				hook: async () => {
					await auth!.credentials.set(PROVIDER, [account("b")]);
				},
			});
			const result = await h.runTask([{ name: "Vanished" }]);
			expect(result.text).toContain("restricted to its OAuth account pool");
			expect(child.calls).toHaveLength(0);
			expect(exchanged).not.toContain("access-b");
		});

		it("a credential error retry never rotates to another binding", async () => {
			spyExchange();
			const parent = routeModel(OPUS);
			const child = routeModel(CHILD, [
				{ stopReason: "error", errorMessage: "401 invalid authentication credentials", responseStatus: 401 },
			]);
			const h = await harness({
				parent,
				models: [child],
				policy,
				settings: { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 },
				setup: async auth => {
					await auth.credentials.set(PROVIDER, [account("a"), account("b")]);
				},
			});
			await h.runTask([{ name: "Retried" }]);
			expect(child.calls.length).toBeGreaterThan(0);
			expect(new Set(child.calls.map(call => call.options?.apiKey))).toEqual(new Set(["access-a"]));
			expect(exchanged).not.toContain("access-b");
		});
	});

	it("the effort ceiling drops below the level before a revived turn: 0 sends", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy: { pick: { task: SONNET }, level: { task: "high" } } });
		expect((await h.runTask([{ name: "Ceiling" }])).isError).toBe(false);
		expect(reasoningOf(child)).toEqual([Effort.High]);
		const authorization = h.root!.children.get("Ceiling")!;
		cfgTaskMaxEffort.override(h.settings, Effort.Low);
		// The policy cannot reauthorize a route whose level is no longer offered.
		await expect(
			reauthorizeManagedSubagent({
				root: h.root!,
				session: h.session,
				childId: "Ceiling",
				call: "follow",
				item: "0",
			}),
		).rejects.toThrow("no longer qualifies");
		// Even replaying the stale authorization, the revived child's gate refuses the request.
		const revived = await runSubagentFollowUpTurn({
			id: "Ceiling",
			agent: AGENTS[0]!,
			message: "Continue.",
			managedAuthorization: authorization,
		}).catch(error => ({ error: String(error), exitCode: 1 }));
		expect(revived.exitCode).not.toBe(0);
		expect(child.calls).toHaveLength(1);
	});

	it.each(["vibe", "workpool follow-up", "restored child"])("%s without authorization: 0 sends", async entry => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy: { pick: { task: SONNET } } });
		if (entry === "vibe") {
			// Vibe builds executor options itself and spawns through runSubprocess.
			const result = await runSubprocess(
				executorOptions("VibeWorker", {
					cwd: h.session.cwd,
					rootSessionId: h.rootId,
					modelOverride: [SONNET],
					settings: h.settings,
					modelRegistry: h.registry,
					authStorage: h.auth,
				}),
			);
			expect(result.exitCode).not.toBe(0);
			expect(result.error).toContain("no routing authorization");
		} else {
			expect((await h.runTask([{ name: "Worker" }])).isError).toBe(false);
			await expect(
				runSubagentFollowUpTurn({
					id: "Worker",
					agent: AGENTS[0]!,
					message: "More work.",
					...(entry === "restored child" ? { restore: true } : {}),
				}),
			).rejects.toThrow("no routing authorization");
		}
		expect(child.calls).toHaveLength(entry === "vibe" ? 0 : 1);
		expect(parent.calls).toHaveLength(0);
	});

	it("a timeout after the reservation committed plus the identical retry: one reservation, at most one execution", async () => {
		const limit = managedPolicyLimits.timeoutMs;
		managedPolicyLimits.timeoutMs = 1_500;
		cleanups.push(() => {
			managedPolicyLimits.timeoutMs = limit;
		});
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy: { pick: { task: SONNET }, sleepFirstMs: 4_000 } });
		const result = await h.runTask([{ name: "Reconciled" }]);
		expect(result.isError).toBe(false);
		const dispatches = await h.ops("dispatch");
		expect(dispatches).toHaveLength(2);
		expect(dispatches[1]).toEqual(dispatches[0]!);
		expect(Object.keys(await h.reservations())).toHaveLength(1);
		expect(child.calls).toHaveLength(1);
	});

	it("two worktrees with the same plan digest claim rows independently", async () => {
		const phase = { binding: { path: "README/Plans/079-x.md", phase: 3, digest: "abc123", rows: [{}, {}] } };
		const results: string[][] = [];
		for (const name of ["one", "two"]) {
			const parent = routeModel(OPUS);
			const child = routeModel(SONNET);
			const h = await harness({ parent, models: [child], policy: { pick: { task: SONNET }, phase } });
			const tool = createBeginPlanPhaseTool(h.root!);
			await tool.execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
				sessionManager: { getCwd: () => h.session.cwd },
			} as never);
			expect((await h.runTask([{ name: `Row-${name}`, rows: [1] }])).isError).toBe(false);
			const [dispatch] = await h.ops("dispatch");
			results.push([dispatch!.binding!.cwd, JSON.stringify(dispatch!.binding!.unclaimedRows)]);
			// Within one worktree the next claim must be the next outstanding row.
			const repeat = await h.runTask([{ name: `Again-${name}`, rows: [1] }]);
			expect(repeat.isError).toBe(true);
			expect(repeat.text).toContain("next outstanding rows are [2]");
		}
		expect(results[0]![0]).not.toBe(results[1]![0]);
		expect(results.map(entry => entry[1])).toEqual(["[1,2]", "[1,2]"]);
	});

	it("an unmanaged run keeps the stock schema and requests, and never runs a policy", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], managed: false });
		const tool = TaskTool.withAgents(h.session, h.agents);
		// The schema the stock (pre-Plan 079) call shape computes for these settings: no `rows` option.
		const stock = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: true,
			effortEnabled: cfgTaskEnableEffort.get(h.settings),
			evalToolsEnabled: evalToolsEnabled(h.session),
			structured: cfgTaskStructured.get(h.settings),
			steps: cfgTaskSteps.get(h.settings),
			perCallModel: true,
			defaultAgent: "task",
		});
		expect(tool.parameters).toBe(stock);
		expect(JSON.stringify(tool.parameters.json)).not.toContain("rows");
		expect((await h.runTask([{ name: "Stock", model: `${SONNET}:low` }])).isError).toBe(false);
		expect(reasoningOf(child)).toEqual([Effort.Low]);
		expect(await h.ops()).toHaveLength(0);
		expect(managedRootById(h.rootId)).toBeUndefined();
	});
});

describe("managed dispatch refusals send nothing (contract §3)", () => {
	it.each([
		{ label: "missing policy executable", argv: ["/nonexistent/borg", "model", "policy"], expected: "missing" },
		{ label: "relative policy executable", argv: ["borg", "model", "policy"], expected: "absolute" },
		{ label: "failed policy", policy: { exit: 3 }, expected: "exited with status 3" },
		{ label: "unparsable answer", policy: { garbage: true }, expected: "not JSON" },
		{
			label: "policy refusal",
			policy: { refuse: "General B is empty: move a model into B" },
			expected: "B is empty",
		},
		{ label: "forged offer", policy: { foreign: true }, expected: "names no offer" },
	])("$label", async ({ argv, policy, expected }) => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy, policyArgv: argv });
		const result = await h.runTask([{ name: "Refused" }]);
		expect(result.isError).toBe(true);
		expect(result.text).toContain(expected);
		expect(sends(parent, child)).toBe(0);
	});

	it("a policy that times out twice blocks the call", async () => {
		const limit = managedPolicyLimits.timeoutMs;
		managedPolicyLimits.timeoutMs = 600;
		cleanups.push(() => {
			managedPolicyLimits.timeoutMs = limit;
		});
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy: { sleepMs: 3_000 } });
		const result = await h.runTask([{ name: "Slow" }]);
		expect(result.text).toContain("did not answer");
		expect(sends(parent, child)).toBe(0);
	});

	it("a conflicting task.agentModelOverrides entry: 0 sends", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({
			parent,
			models: [child],
			policy: { pick: { task: SONNET } },
			settings: { "task.agentModelOverrides": { task: SONNET } },
		});
		const result = await h.runTask([{ name: "Override" }]);
		expect(result.text).toContain("task.agentModelOverrides");
		expect(sends(parent, child)).toBe(0);
		const [dispatch] = await h.ops("dispatch");
		expect(dispatch!.agents!.task).toMatchObject({ override: SONNET });
	});

	it("an unavailable owner pin: 0 sends", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const mention: AgentDefinition = {
			...testAgent("fable-mention"),
			model: ["anthropic/claude-fable-5-2:high"],
			thinkingLevel: Effort.High,
			source: "user",
		};
		const h = await harness({ parent, models: [child], sessionAgents: [mention] });
		const result = await h.runTask([{ name: "Pinned", agent: "fable-mention" }]);
		expect(result.text).toContain("pin anthropic/claude-fable-5-2");
		expect(sends(parent, child)).toBe(0);
	});

	it("a preflight-invalid batch never reaches the policy or a provider", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child] });
		const result = await h.runTask([{ name: "Valid" }, { name: "Invalid", agent: "missing-agent" }]);
		expect(result.text).toContain('Unknown agent "missing-agent"');
		expect(await h.ops()).toHaveLength(0);
		expect(sends(parent, child)).toBe(0);
	});

	it("a caller model other than the policy's decision: 0 sends", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		const h = await harness({ parent, models: [sonnet, sol], policy: { pick: { task: SONNET } } });
		const result = await h.runTask([{ name: "Mismatch", model: SOL }]);
		expect(result.text).toContain("the routing policy assigned");
		expect(sends(parent, sonnet, sol)).toBe(0);
	});

	it("per-call selection switched off refuses managed delegation with that reason", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], settings: { "task.perCallModel": "off" } });
		const result = await h.runTask([{ name: "Off" }]);
		expect(result.text).toContain("task.perCallModel");
		expect(await h.ops()).toHaveLength(0);
		expect(sends(parent, child)).toBe(0);
	});
});

describe("managed dispatch runs exactly the decision", () => {
	it.each([
		{ parent: OPUS, child: SONNET, label: "Opus parent, same-provider child" },
		{ parent: OPUS, child: SOL, label: "Opus parent, cross-provider child" },
		{ parent: ASTRA, child: SOL, label: "Astra parent, same-provider child" },
		{ parent: ASTRA, child: SONNET, label: "Astra parent, cross-provider child" },
	])("$label", async ({ parent: parentRoute, child: childRoute }) => {
		const parent = routeModel(parentRoute);
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		const chosen = childRoute === SONNET ? sonnet : sol;
		const h = await harness({ parent, models: [sonnet, sol], policy: { pick: { task: childRoute } } });
		const result = await h.runTask([{ name: "Routed" }]);
		expect(result.isError).toBe(false);
		expect(chosen.calls).toHaveLength(1);
		expect(reasoningOf(chosen)).toEqual([Effort.Medium]);
		expect(sends(parent)).toBe(0);
		const [dispatch] = await h.ops("dispatch");
		expect(dispatch).toMatchObject({ op: "dispatch", root: h.rootId, attempt: 1, sessionHarness: "omp" });
		// Routing metadata only: never the assignment, context or a credential.
		const wire = JSON.stringify(dispatch);
		for (const secret of ["Answer briefly", "Shared context", "test-key"]) expect(wire).not.toContain(secret);
		expect((await settledHolds(h, 1)).map(op => op.outcome)).toEqual(["spent"]);
	});

	it.each(["reviewer", "security-reviewer", "scout", "sonic"])(
		"%s items are dispatched under their own role",
		async agent => {
			const parent = routeModel(ASTRA);
			const sonnet = routeModel(SONNET);
			const h = await harness({ parent, models: [sonnet], policy: { pick: { [agent]: SONNET } } });
			expect((await h.runTask([{ name: "Aux", agent }])).isError).toBe(false);
			const [dispatch] = await h.ops("dispatch");
			expect(dispatch!.items).toEqual([{ item: "0", agent }]);
			expect(sonnet.calls).toHaveLength(1);
			expect(parent.calls).toHaveLength(0);
		},
	);

	it("a specialist keeps its own chain outside the policy", async () => {
		const parent = routeModel(OPUS);
		const sol = routeModel(SOL);
		const h = await harness({ parent, models: [sol] });
		expect((await h.runTask([{ name: "Specialist", agent: "computer-use" }])).isError).toBe(false);
		expect(await h.ops("dispatch")).toHaveLength(0);
		expect(sol.calls).toHaveLength(1);
	});

	it("an owner pin runs at exactly the tagged route and level", async () => {
		const parent = routeModel(ASTRA);
		const opus = routeModel(OPUS);
		const mention: AgentDefinition = {
			...testAgent("opus-mention"),
			model: [`${OPUS}:high`],
			thinkingLevel: Effort.High,
			source: "user",
		};
		const h = await harness({ parent, models: [opus], sessionAgents: [mention] });
		expect((await h.runTask([{ name: "Pinned", agent: "opus-mention" }])).isError).toBe(false);
		const [dispatch] = await h.ops("dispatch");
		expect(dispatch!.items).toEqual([{ item: "0", agent: "opus-mention", pin: OPUS, effort: "high" }]);
		expect(reasoningOf(opus)).toEqual([Effort.High]);
	});

	it("an ACP route is never offered", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const agy = Object.assign(routeModel("antigravity-cli/claude-opus-5-5"), { api: "antigravity-cli" });
		const h = await harness({ parent, models: [sonnet, agy as MockModel] });
		await h.runTask([{ name: "NoAcp" }]);
		const [dispatch] = await h.ops("dispatch");
		expect(dispatch!.agents!.task!.offers.map(offer => offer.route)).not.toContain("antigravity-cli/claude-opus-5-5");
	});

	it("offers only levels within the effort ceiling, never a clamp", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET, undefined, [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
		const h = await harness({ parent, models: [sonnet], settings: { "task.maxEffort": "medium" } });
		await h.runTask([{ name: "Ceilinged" }]);
		const [dispatch] = await h.ops("dispatch");
		const offer = dispatch!.agents!.task!.offers.find(entry => entry.route === SONNET);
		expect(offer?.levels).toEqual(["low", "medium"]);
	});

	it("eval agent() dispatches alone; a bound phase blocks root eval implementation", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const phase = { binding: { path: "README/Plans/079-x.md", phase: 3, digest: "d", rows: 1 } };
		const h = await harness({ parent, models: [sonnet], policy: { pick: { task: SONNET }, phase } });
		const execution = await runStructuredSubagent({
			session: h.session,
			invocationKind: "eval",
			assignment: "Answer briefly.",
			agent: "task",
			structured: false,
			identity: { id: "EvalAgent" },
			keepAlive: false,
		});
		expect(execution.result.exitCode).toBe(0);
		expect(await h.ops("dispatch")).toHaveLength(1);
		await createBeginPlanPhaseTool(h.root!).execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		await expect(
			runStructuredSubagent({
				session: h.session,
				invocationKind: "eval",
				assignment: "Implement it.",
				agent: "task",
				structured: false,
				keepAlive: false,
			}),
		).rejects.toThrow("not eval agent()/workpool()");
		expect(sonnet.calls).toHaveLength(1);
	});

	it("a workpool follow-up turn runs on a fresh authorization for the same route", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet], policy: { pick: { task: SONNET } } });
		expect((await h.runTask([{ name: "Pooled" }])).isError).toBe(false);
		const prior = h.root!.children.get("Pooled") as ManagedRouteAuthorization;
		const fresh = await reauthorizeManagedSubagent({
			root: h.root!,
			session: h.session,
			childId: "Pooled",
			call: "pool-b2",
			item: "0",
		});
		expect(fresh).toMatchObject({ route: prior.route, level: prior.level, pool: prior.pool, call: "pool-b2" });
		expect(fresh.offer).not.toBe(prior.offer);
		const followUp = await runSubagentFollowUpTurn({
			id: "Pooled",
			agent: AGENTS[0]!,
			message: "Next batch.",
			managedAuthorization: fresh,
		});
		expect(followUp.exitCode).toBe(0);
		expect(sonnet.calls).toHaveLength(2);
		const [, second] = await h.ops("dispatch");
		expect(second!.agents!.task!.offers).toHaveLength(1);
	});

	it("a nested call dispatches under the root and cannot claim rows", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet], policy: { pick: { task: SONNET } }, depth: 1 });
		expect((await h.runTask([{ name: "Nested" }])).isError).toBe(false);
		const [dispatch] = await h.ops("dispatch");
		expect(dispatch!.root).toBe(h.rootId);
		const rows = await h.runTask([{ name: "NestedRow", rows: [1] }]);
		expect(rows.text).toContain("Only the root session can claim plan rows");
		expect(sonnet.calls).toHaveLength(1);
	});

	it("a worker thread adopts the managed root and refuses unauthorized spawns there", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet] });
		// The bridge clones the snapshot into the worker, whose registry starts empty.
		const snapshot = structuredClone(
			subagentRunRequest(executorOptions("WorkerChild", { rootSessionId: h.rootId })).managedRoot,
		);
		expect(snapshot).toEqual({ rootSessionId: h.rootId, policy: h.root!.policy });
		h.root!.detach();
		expect(managedRootById(h.rootId)).toBeUndefined();
		adoptManagedRoot(snapshot!);
		expect(managedRootById(h.rootId)?.policy).toEqual(h.root!.policy);
		expect(managedChildSessionOptions({ taskDepth: 1, rootSessionId: h.rootId })).toMatchObject({
			disableModelFallback: true,
			disableServerSideFallback: true,
		});
		const refused = await runSubprocess(
			executorOptions("WorkerChild", { rootSessionId: h.rootId, modelRegistry: h.registry }),
		);
		expect(refused.error).toContain("no routing authorization");
		expect(sonnet.calls).toHaveLength(0);
		managedRootById(h.rootId)?.detach();
	});

	it("two interleaved shard roots keep their own policy, decisions and bindings", async () => {
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		const first = await harness({ parent: routeModel(OPUS), models: [sonnet], policy: { pick: { task: SONNET } } });
		const second = await harness({ parent: routeModel(ASTRA), models: [sol], policy: { pick: { task: SOL } } });
		for (const h of [first, second, first, second])
			expect((await h.runTask([{ name: `Shard${++sequence}` }])).isError).toBe(false);
		expect((await first.ops("dispatch")).map(op => op.root)).toEqual([first.rootId, first.rootId]);
		expect((await second.ops("dispatch")).map(op => op.root)).toEqual([second.rootId, second.rootId]);
		expect(sonnet.calls).toHaveLength(2);
		expect(sol.calls).toHaveLength(2);
	});

	it("system work of a managed root stays ungated", async () => {
		const h = await harness({ parent: routeModel(OPUS), models: [routeModel(SONNET)] });
		// The root's own loop (and its auxiliary inference) is not a managed child.
		expect(managedChildSessionOptions({ taskDepth: 0, rootSessionId: h.rootId })).toBeUndefined();
		expect(managedChildSessionOptions({ taskDepth: 1, rootSessionId: "unmanaged-root" })).toBeUndefined();
	});
});

describe("sdk seam", () => {
	it("a managed main session gets begin_plan_phase; an unauthorized child of it sends nothing", async () => {
		const dir = await TempDir.create("omp-managed-sdk-");
		const auth = await AuthStorage.create(dir.join("auth.db"), { usagePoolKeyPath: dir.join("usage-pool.key") });
		const sourceId = `managed-sdk-${++sequence}`;
		registerMockApi(sourceId);
		const sessions: { dispose(): Promise<void> }[] = [];
		cleanups.push(async () => {
			for (const session of sessions) await session.dispose();
			unregisterCustomApis(sourceId);
			auth.close();
			await dir.remove();
		});
		auth.keys.setRuntime("mock", "test-key");
		const model = createMockModel({ id: "worker", handler: () => ({ content: ["Done."] }) });
		const settings = Settings.isolated({ "compaction.enabled": false, "marketplace.autoUpdate": "off" });
		const { argv } = await writePolicy(dir, {});
		const root = await openMockSession(dir, auth, { model, settings, subagentPolicy: argv, toolNames: ["read"] });
		const stock = await openMockSession(dir, auth, { model, settings, toolNames: ["read"] });
		sessions.push(root, stock);
		expect(root.getToolByName("begin_plan_phase")).toBeDefined();
		expect(stock.getToolByName("begin_plan_phase")).toBeUndefined();
		expect(managedRootById(root.sessionId)?.policy).toEqual(argv);
		expect(managedRootById(stock.sessionId)).toBeUndefined();

		const child = await openMockSession(dir, auth, {
			model,
			settings,
			toolNames: ["read"],
			taskDepth: 1,
			rootSessionId: root.sessionId,
			agentId: "Unauthorized",
			parentTaskPrefix: "Unauthorized",
		});
		sessions.push(child);
		await child.prompt("Do the work.").catch(() => {});
		expect(model.calls).toHaveLength(0);
		await stock.prompt("Stock work.");
		expect(model.calls).toHaveLength(1);
	});
});

describe("plan execution arming", () => {
	async function skillSession(dir: TempDir, admit: "now" | "later") {
		const skills = [];
		for (const name of ["execute-plan", "reviewer"]) {
			const filePath = dir.join(`${name}/SKILL.md`);
			await Bun.write(filePath, `---\nname: ${name}\ndescription: ${name}\n---\n\nBody.\n`);
			skills.push({ name, description: name, filePath, baseDir: dir.join(name), source: "project" });
		}
		let admitLater: (() => void) | undefined;
		const prompted = Promise.withResolvers<void>();
		const session = {
			buildUserSkillPrompt: buildSkillPromptMessage,
			renderUserSkillPrompt: async (skill: never, input: never, body: never) =>
				renderSkillPromptMessage(skill, input, body),
			skillsSettings: { enableSkillCommands: true },
			skills,
			promptCustomMessage: async (_message: unknown, options?: { onPromptAdmitted?: () => void }) => {
				if (admit === "now") options?.onPromptAdmitted?.();
				else admitLater = () => options?.onPromptAdmitted?.();
				prompted.resolve();
				return true;
			},
		} as unknown as RpcSkillCommandSession;
		return { session, admit: () => admitLater?.(), prompted: prompted.promise };
	}

	function dispatch(session: RpcSkillCommandSession, root: ManagedRoot, message: string, isCurrent?: () => boolean) {
		const results = new RpcPromptResults(
			{ isRunActive: false, isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0 },
			() => {},
		);
		return dispatchRpcSkillPrompt({
			ticket: results.begin("cmd"),
			results,
			session,
			message,
			streamingBehavior: "followUp",
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			isCurrent,
			onSkillAdmitted: skill => armManagedRootForSkill(root, skill.name),
		});
	}

	it("arms on a direct admitted invocation, refusing row work until a phase is bound", async () => {
		const sonnet = routeModel(SONNET);
		const phase = { binding: { path: "README/Plans/079-x.md", phase: 3, digest: "d", rows: 2 } };
		const h = await harness({
			parent: routeModel(OPUS),
			models: [sonnet],
			policy: { pick: { task: SONNET }, phase },
		});
		const { session } = await skillSession(h.dir, "now");
		await dispatch(session, h.root!, "/skill:execute-plan README/Plans/079-x.md");
		expect(h.root!.armed).toBe(true);
		const refused = await h.runTask([{ name: "Early", rows: [1] }]);
		expect(refused.text).toContain("armed but no phase is bound");
		expect(await h.ops()).toHaveLength(0);
		await createBeginPlanPhaseTool(h.root!).execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		expect((await h.runTask([{ name: "RowOne", rows: [1] }])).isError).toBe(false);
		expect(sonnet.calls).toHaveLength(1);
	});

	it("arms a queued invocation only once it is admitted", async () => {
		const h = await harness({ parent: routeModel(OPUS), models: [routeModel(SONNET)] });
		const { session, admit, prompted } = await skillSession(h.dir, "later");
		void dispatch(session, h.root!, "/skill:execute-plan");
		await prompted;
		expect(h.root!.armed).toBe(false);
		admit();
		expect(h.root!.armed).toBe(true);
	});

	it.each([
		{ label: "a cancelled submission", message: "/skill:execute-plan", current: false },
		{ label: "quoted text", message: 'please explain "/skill:execute-plan" first', current: true },
		{ label: "another skill", message: "/skill:reviewer", current: true },
	])("never arms on $label", async ({ message, current }) => {
		const h = await harness({ parent: routeModel(OPUS), models: [routeModel(SONNET)] });
		const { session } = await skillSession(h.dir, "now");
		await dispatch(session, h.root!, message, () => current);
		expect(h.root!.armed).toBe(false);
	});
});
