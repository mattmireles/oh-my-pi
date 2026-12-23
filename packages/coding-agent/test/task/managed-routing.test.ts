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
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { authorizationsFromAnswer } from "@oh-my-pi/pi-coding-agent/task/managed/authorization";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { runAuthorizedFollowUp } from "@oh-my-pi/pi-coding-agent/task/managed/dispatch";
import { managedPolicyLimits } from "@oh-my-pi/pi-coding-agent/task/managed/policy";
import { parseSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/managed/policy-argv";
import {
	adoptManagedRoot,
	armManagedRootForSkill,
	ManagedRoot,
	ManagedSkillArming,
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
	/** Protocol echoed on every answer (B4); default 1, `null` echoes none. */
	protocol?: number | null;
	/** Decisions carry no `hold`, only `holds` (an answer the engine must reject and release). */
	holdless?: boolean;
	/** Decisions list one hold more than the item's rows (an answer the engine must reject and release). */
	extraHold?: boolean;
	/** A `live` settlement takes this long to apply; every settlement records when it applied in applied.jsonl. */
	slowLiveMs?: number;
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
	const echo = config.protocol === undefined ? 1 : config.protocol;
	const reply = value => process.stdout.write(JSON.stringify(echo === null ? value : { protocol: echo, ...value }));
	if (input.op === "phase") return reply(config.phase ?? { refused: { reason: "no plan" } });
	if (input.op === "settle") {
		if (config.slowLiveMs && input.outcome === "live") await Bun.sleep(config.slowLiveMs);
		fs.appendFileSync(dir + "/applied.jsonl", JSON.stringify({ hold: input.hold, outcome: input.outcome }) + "\\n");
		return reply({ state: input.outcome, changed: true });
	}
	if (config.refuse) return reply({ refused: { reason: config.refuse } });
	const reservations = fs.existsSync(reservationsPath) ? JSON.parse(fs.readFileSync(reservationsPath, "utf8")) : {};
	const key = [input.root, input.call, input.attempt].join("|");
	if (reservations[key]) return reply(reservations[key]);
	const decisions = [];
	for (const item of input.items) {
		const offers = input.agents[item.agent].offers;
		if (item.pin && !item.ownerPin) return reply({ refused: { reason: "pin-not-trusted" } });
		const want = item.pin ?? config.pick?.[item.agent] ?? config.pick?.["*"];
		const offer = want ? offers.find(candidate => candidate.route === want) : offers[0];
		if (!offer) return reply({ refused: { reason: "no eligible route for " + item.agent + (item.pin ? " (pin " + item.pin + ")" : "") } });
		const wanted = config.level?.[item.agent] ?? config.level?.["*"];
		const level = offer.levels.length === 0 ? undefined
			: wanted ?? (item.effort && offer.levels.includes(item.effort) ? item.effort : offer.levels.includes("medium") ? "medium" : offer.levels[0]);
		const holds = (item.rows ?? [0]).map(row => "h-" + input.call + "-" + item.item + "-" + row);
		if (config.extraHold) holds.push("h-" + input.call + "-" + item.item + "-extra");
		decisions.push({ item: item.item, offer: config.foreign ? "forged-offer" : offer.offer, route: offer.route, level, pool: offer.pool, ...(config.holdless ? {} : { hold: holds[0] }), holds, reason: "board-order" });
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
	protocol?: unknown;
	root?: string;
	call?: string;
	attempt?: number;
	items?: Array<{ item: string; agent: string; rows?: number[]; pin?: string; ownerPin?: boolean; effort?: string }>;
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
	{ ...testAgent("second-opinion-reviewer"), tools: ["read"] },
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
	/** Managed-blocked launch: the host's reason instead of a policy command. */
	blocked?: string;
	/** Extra fields of the calling tool session (e.g. a system job's). */
	session?: Partial<ToolSession>;
	/** Usage-pool secret file; an unusable path leaves every login's pool unproven. */
	poolKeyPath?: string;
}): Promise<Harness> {
	const run = ++sequence;
	const sourceId = `managed-routing-${run}`;
	const dir = await TempDir.create("omp-managed-routing-");
	const auth = await AuthStorage.create(":memory:", {
		usagePoolKeyPath: options.poolKeyPath ?? dir.join("usage-pool.key"),
	});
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
		// Managed: every available chat model is offerable; narrow the offers to the scripted models.
		"task.perCallModelAllow": options.models.map(model => `${model.provider}/${model.id}`),
		...options.settings,
	});
	const { argv } = options.policyArgv ? { argv: options.policyArgv } : await writePolicy(dir, options.policy ?? {});
	const rootId = options.rootId ?? `root-${run}`;
	const managed = options.managed !== false;
	const root = managed
		? new ManagedRoot(options.blocked !== undefined ? { blocked: options.blocked } : argv)
		: undefined;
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
		...options.session,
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

/** Settle ops once `done` holds for them (or after 10 s). */
async function settledUntil(h: Harness, done: (ops: PolicyOp[]) => boolean): Promise<PolicyOp[]> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const settles = await h.ops("settle");
		if (done(settles) || Date.now() > deadline) return settles;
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
		expect(result.text).toContain("pin-not-trusted");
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
		expect(dispatch!.items).toEqual([
			{ item: "0", agent: "opus-mention", pin: OPUS, ownerPin: true, effort: "high" },
		]);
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

describe("policy protocol and hold contract (B3, B4)", () => {
	it("every policy operation carries protocol 1", async () => {
		const h = await harness({
			parent: routeModel(OPUS),
			models: [routeModel(SONNET)],
			policy: { pick: { task: SONNET } },
		});
		expect((await h.runTask([{ name: "Versioned" }])).isError).toBe(false);
		await settledHolds(h, 1);
		expect((await h.ops()).map(op => [op.op, op.protocol])).toEqual([
			["dispatch", 1],
			["settle", 1],
		]);
	});

	it.each([
		{ label: "no protocol echo", policy: { protocol: null }, expected: "does not echo protocol 1", holds: 1 },
		{ label: "another protocol", policy: { protocol: 2 }, expected: "speaks protocol 2", holds: 1 },
		{ label: "a decision without a hold", policy: { holdless: true }, expected: "carries no hold", holds: 1 },
		{
			label: "more holds than rows",
			policy: { extraHold: true },
			expected: "needs 1 hold(s) but carries 2",
			holds: 2,
		},
	])("an answer with $label is refused before any send and every hold it names is released", async options => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy: { pick: { task: SONNET }, ...options.policy } });
		const result = await h.runTask([{ name: "Rejected" }]);
		expect(result.isError).toBe(true);
		expect(result.text).toContain(options.expected);
		expect(sends(parent, child)).toBe(0);
		const settles = await settledHolds(h, options.holds);
		expect(settles).toHaveLength(options.holds);
		expect(settles.every(op => op.outcome === "refused-pre-spend" && op.hold?.startsWith("h-"))).toBe(true);
	});

	it("a call aborted while the policy reserved replays the reservation and releases it", async () => {
		const parent = routeModel(OPUS);
		const child = routeModel(SONNET);
		const h = await harness({ parent, models: [child], policy: { pick: { task: SONNET }, sleepFirstMs: 3_000 } });
		const controller = new AbortController();
		const running = runStructuredSubagent({
			session: h.session,
			invocationKind: "eval",
			assignment: "Answer briefly.",
			agent: "task",
			structured: false,
			keepAlive: false,
			signal: controller.signal,
		});
		// The first dispatch commits its reservation before it sleeps; abort while it sleeps.
		for (const deadline = Date.now() + 5_000; !(await Bun.file(h.dir.join("slept")).exists());) {
			if (Date.now() > deadline) throw new Error("the policy never reserved");
			await Bun.sleep(20);
		}
		controller.abort(new Error("caller went away"));
		await expect(running).rejects.toThrow();
		const settles = await settledHolds(h, 1);
		expect(settles.map(op => op.outcome)).toEqual(["refused-pre-spend"]);
		expect(Object.keys(await h.reservations())).toHaveLength(1);
		expect(sends(parent, child)).toBe(0);
	});

	it("row items carry only their rows; owner pins carry ownerPin", async () => {
		const sonnet = routeModel(SONNET);
		const opus = routeModel(OPUS);
		const mention: AgentDefinition = {
			...testAgent("opus-mention"),
			model: [`${OPUS}:high`],
			thinkingLevel: Effort.High,
			source: "user",
		};
		const phase = { binding: { path: "README/Plans/079-x.md", phase: 3, digest: "d", rows: 1 } };
		const h = await harness({
			parent: routeModel(ASTRA),
			models: [sonnet, opus],
			policy: { pick: { task: SONNET }, phase },
			sessionAgents: [mention],
			settings: { "task.enableEffort": true },
		});
		await createBeginPlanPhaseTool(h.root!).execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		const result = await h.runTask([
			{ name: "Row", rows: [1] } as Partial<TaskParams> & { name: string },
			{ name: "Pinned", agent: "opus-mention" },
		]);
		expect(result.isError).toBe(false);
		const [dispatch] = await h.ops("dispatch");
		expect(dispatch!.items).toEqual([
			{ item: "0", agent: "task", rows: [1] },
			{ item: "1", agent: "opus-mention", pin: OPUS, ownerPin: true, effort: "high" },
		]);
	});

	it("refuses taskClass, model, or effort on bound row items", async () => {
		const sonnet = routeModel(SONNET);
		const phase = { binding: { path: "README/Plans/079-x.md", phase: 3, digest: "d", rows: 1 } };
		const h = await harness({
			parent: routeModel(ASTRA),
			models: [sonnet],
			policy: { pick: { task: SONNET }, phase },
			settings: { "task.enableEffort": true },
		});
		await createBeginPlanPhaseTool(h.root!).execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		const refused = await h.runTask([
			{ name: "RowClass", rows: [1], taskClass: "design" } as Partial<TaskParams> & { name: string },
		]);
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain("bound plan rows");
		const refusedEffort = await h.runTask([
			{ name: "RowEffort", rows: [1], effort: "hi" } as Partial<TaskParams> & { name: string },
		]);
		expect(refusedEffort.isError).toBe(true);
		expect(refusedEffort.text).toContain("bound plan rows");
		expect(sends(routeModel(ASTRA), sonnet)).toBe(0);
	});
});

describe("managed-blocked launch (B2)", () => {
	it("parses the blocked form of --subagent-policy and rejects malformed ones", () => {
		expect(parseSubagentPolicy('{"blocked":"borg is not on PATH"}')).toEqual({ blocked: "borg is not on PATH" });
		expect(parseSubagentPolicy('["/opt/borg","model","policy"]')).toEqual(["/opt/borg", "model", "policy"]);
		for (const raw of ['{"blocked":""}', '{"blocked":"x","extra":1}', '{"reason":"x"}', "[]", '"borg"']) {
			expect(() => parseSubagentPolicy(raw)).toThrow();
		}
	});

	it("refuses every ordinary delegation, begin_plan_phase and an armed phase commit with the host's reason", async () => {
		const reason = "borg was not found on the login-shell PATH; install Borg";
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		const h = await harness({ parent, models: [sonnet, sol], blocked: reason });
		const refused = await h.runTask([{ name: "Ordinary" }, { name: "Review", agent: "reviewer" }]);
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain(reason);
		await expect(
			runStructuredSubagent({
				session: h.session,
				invocationKind: "eval",
				assignment: "Answer briefly.",
				agent: "scout",
				structured: false,
				keepAlive: false,
			}),
		).rejects.toThrow(reason);
		await expect(
			createBeginPlanPhaseTool(h.root!).execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
				sessionManager: { getCwd: () => h.session.cwd },
			} as never),
		).rejects.toThrow(reason);
		armManagedRootForSkill(h.root, "execute-plan");
		await expect(
			createCommitPrelude(h.session).invoke({ action: "commit", draft: "d1", subject: "feat: phase" }, {
				toolCallId: "commit",
				signal: undefined,
			} as never),
		).rejects.toThrow(reason);
		expect(await h.ops()).toHaveLength(0);
		expect(sends(parent, sonnet, sol)).toBe(0);
		// A specialist is not ordinary delegation: it keeps its own chain.
		expect((await h.runTask([{ name: "Specialist", agent: "computer-use" }])).isError).toBe(false);
		expect(sol.calls).toHaveLength(1);
	});

	it("an SDK session launched blocked stays usable and advertises its managed root", async () => {
		const dir = await TempDir.create("omp-managed-blocked-");
		const auth = await AuthStorage.create(dir.join("auth.db"), { usagePoolKeyPath: dir.join("usage-pool.key") });
		const sourceId = `managed-blocked-${++sequence}`;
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
		const root = await openMockSession(dir, auth, {
			model,
			settings,
			subagentPolicy: { blocked: "no Borg" },
			toolNames: ["read"],
		});
		sessions.push(root);
		expect(managedRootById(root.sessionId)?.blocked).toBe("no Borg");
		await root.prompt("Parent work.");
		expect(model.calls).toHaveLength(1);
	});
});

describe("system jobs keep their policy (plan Mode table)", () => {
	it("a /security scan's reviewer runs on the scan's own override, outside the policy", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		const h = await harness({
			parent,
			models: [sonnet, sol],
			policy: { pick: { "*": SONNET } },
			settings: { "task.agentModelOverrides": { "security-reviewer": SOL } },
		});
		// The scan session joins the host's tree (Agent Hub, spend) as a system job.
		const scan = taskSession(undefined, {
			...h.session,
			getSessionId: () => "security-scan",
			getRootSessionId: () => h.rootId,
			systemJob: true,
		});
		const tool = TaskTool.withAgents(scan, h.agents);
		const result = await tool.execute("scan-call", {
			context: "Scan.",
			tasks: [{ name: "Reviewer", agent: "security-reviewer", task: "Review.", solutionSpace: "one fix" }],
		} as TaskParams);
		expect(result.isError).not.toBe(true);
		expect(await h.ops()).toHaveLength(0);
		expect(sol.calls).toHaveLength(1);
		expect(sends(parent, sonnet)).toBe(0);
		// The same spawn from an ordinary session of the tree goes through the policy, whose hard override conflicts.
		const ordinary = await h.runTask([{ name: "Ordinary", agent: "security-reviewer" }]);
		expect(ordinary.text).toContain("task.agentModelOverrides");
	});
});

describe("unproven subscription pools", () => {
	const PROVIDER = "unit-unproven";
	const CHILD = `${PROVIDER}/claude-sonnet-5-5`;
	const login = (suffix: string): OAuthCredential => ({
		type: "oauth",
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 3_600_000,
		accountId: `acc-${suffix}`,
		email: `${suffix}@example.com`,
	});

	it("offers one login for the unproven logins, the one selection takes first, never a rotation across them", async () => {
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});
		const parent = routeModel(OPUS);
		const child = routeModel(CHILD, [
			{ stopReason: "error", errorMessage: "401 invalid authentication credentials", responseStatus: 401 },
		]);
		let auth: AuthStorage | undefined;
		const h = await harness({
			parent,
			models: [child],
			policy: { pick: { task: CHILD } },
			// No pool secret: neither login's subscription is provable.
			poolKeyPath: "/dev/null/usage-pool.key",
			settings: { "retry.enabled": true, "retry.maxRetries": 2, "retry.baseDelayMs": 1 },
			setup: async storage => {
				auth = storage;
				await storage.credentials.set(PROVIDER, [login("a"), login("b")]);
			},
		});
		const pools = auth!.usage.credentialPools(PROVIDER);
		expect(pools.map(entry => entry.pool)).toEqual([undefined, undefined]);
		await h.runTask([{ name: "Unproven" }]);
		const offers = (await h.ops("dispatch"))[0]!.agents!.task!.offers.filter(offer => offer.route === CHILD);
		expect(offers).toHaveLength(1);
		expect(offers[0]!.pool).toBeNull();
		// The authorization binds exactly one login; a credential-error retry stays on it.
		expect(h.root!.children.get("Unproven")?.credentials).toEqual({
			provider: PROVIDER,
			identityKeys: ["account:acc-a"],
		});
		expect(child.calls.length).toBeGreaterThan(0);
		expect(new Set(child.calls.map(call => call.options?.apiKey))).toEqual(new Set(["access-a"]));
		// With login a blocked, selection would take b first: the offer binds b alone.
		auth!.sessions.restrict(PROVIDER, "probe", ["account:acc-a"]);
		await auth!.keys.get(PROVIDER, "probe");
		await auth!.limits.markReached(PROVIDER, "probe", { retryAfterMs: 60_000 });
		expect(auth!.usage.credentialPools(PROVIDER).map(entry => entry.blocked)).toEqual([true, undefined]);
		await h.runTask([{ name: "AfterBlock" }]);
		expect(h.root!.children.get("AfterBlock")?.credentials).toEqual({
			provider: PROVIDER,
			identityKeys: ["account:acc-b"],
		});
	});
});

describe("send gate: payload routing per wire API", () => {
	const ROOT_ROUTE = "mock/worker";

	async function gatedChild(hook: (payload: Record<string, unknown>) => unknown, api: string, payload: () => unknown) {
		const dir = await TempDir.create("omp-managed-payload-");
		const auth = await AuthStorage.create(dir.join("auth.db"), { usagePoolKeyPath: dir.join("usage-pool.key") });
		const sourceId = `managed-payload-${++sequence}`;
		registerMockApi(sourceId);
		const sessions: { dispose(): Promise<void> }[] = [];
		cleanups.push(async () => {
			for (const session of sessions) await session.dispose();
			unregisterCustomApis(sourceId);
			auth.close();
			await dir.remove();
		});
		auth.keys.setRuntime("mock", "test-key");
		const refusals: string[] = [];
		const model = createMockModel({
			id: "worker",
			// Stands in for a provider transport: it hands its wire payload to the session's onPayload.
			handler: async (_context, options) => {
				try {
					await options?.onPayload?.(payload(), { ...model, api } as never);
				} catch (error) {
					refusals.push(String(error));
				}
				return { content: ["Done."] };
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "marketplace.autoUpdate": "off" });
		const { argv } = await writePolicy(dir, {});
		const root = await openMockSession(dir, auth, { model, settings, subagentPolicy: argv, toolNames: ["read"] });
		sessions.push(root);
		const authorization: ManagedRouteAuthorization = {
			kind: "route",
			offer: "o-1",
			root: root.sessionId,
			cwd: dir.path(),
			call: "c-1",
			item: "0",
			attempt: 1,
			agent: "task",
			route: ROOT_ROUTE,
			pool: null,
			holds: ["h-1"],
		};
		const child = await openMockSession(dir, auth, {
			model,
			settings,
			toolNames: ["read"],
			taskDepth: 1,
			rootSessionId: root.sessionId,
			agentId: "Gated",
			parentTaskPrefix: "Gated",
			managedAuthorization: authorization,
			extensions: [
				api => {
					api.on("before_provider_request", event => hook(event.payload as Record<string, unknown>));
				},
			],
		});
		sessions.push(child);
		await child.prompt("Do the work.");
		return refusals;
	}

	it.each([
		{
			label: "Google thinkingConfig mutated in place",
			api: "google-generative-ai",
			payload: () => ({ model: "gemini", contents: [], config: { thinkingConfig: { thinkingLevel: "LOW" } } }),
			hook: (payload: Record<string, unknown>) => {
				(payload.config as { thinkingConfig: { thinkingLevel: string } }).thinkingConfig.thinkingLevel = "HIGH";
			},
		},
		{
			label: "Bedrock additionalModelRequestFields replaced",
			api: "bedrock-converse-stream",
			payload: () => ({ messages: [], additionalModelRequestFields: { thinking: { type: "disabled" } } }),
			hook: (payload: Record<string, unknown>) => ({
				...payload,
				additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 32_000 } },
			}),
		},
		{
			label: "OpenRouter provider order mutated in place",
			api: "openai-completions",
			payload: () => ({ model: "x", messages: [], provider: { order: ["anthropic"] } }),
			hook: (payload: Record<string, unknown>) => {
				(payload.provider as { order: string[] }).order = ["deepinfra"];
			},
		},
	])("refuses $label", async ({ api, payload, hook }) => {
		const refusals = await gatedChild(hook, api, payload);
		expect(refusals).toHaveLength(1);
		expect(refusals[0]).toContain("changed its model, routing or reasoning");
	});

	it("lets a hook rewrite non-routing fields", async () => {
		const refusals = await gatedChild(
			payload => {
				payload.contents = [{ role: "user", parts: [{ text: "rewritten" }] }];
				payload.metadata = { tag: "x" };
			},
			"google-generative-ai",
			() => ({ model: "gemini", contents: [], config: { thinkingConfig: { thinkingLevel: "LOW" } } }),
		);
		expect(refusals).toEqual([]);
	});
});

describe("plan execution arming at delivery", () => {
	async function queuedSkillSession(dir: TempDir, queued: object) {
		const filePath = dir.join("execute-plan/SKILL.md");
		await Bun.write(filePath, "---\nname: execute-plan\ndescription: execute-plan\n---\n\nBody.\n");
		return {
			buildUserSkillPrompt: buildSkillPromptMessage,
			renderUserSkillPrompt: async (skill: never, input: never, body: never) =>
				renderSkillPromptMessage(skill, input, body),
			skillsSettings: { enableSkillCommands: true },
			skills: [
				{
					name: "execute-plan",
					description: "execute-plan",
					filePath,
					baseDir: dir.join("execute-plan"),
					source: "project",
				},
			],
			// A busy session: the invocation goes onto the follow-up queue.
			promptCustomMessage: async (
				_message: unknown,
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) => {
				options?.onPromptQueued?.([queued]);
				options?.onPromptAdmitted?.();
				return true;
			},
		} as unknown as RpcSkillCommandSession;
	}

	async function queue(h: Harness, arming: ManagedSkillArming<object>, queued: object) {
		const results = new RpcPromptResults(
			{ isRunActive: true, isStreaming: true, hasAdmittedSubmission: false, queuedMessageCount: 0 },
			() => {},
		);
		await dispatchRpcSkillPrompt({
			ticket: results.begin("cmd"),
			results,
			session: await queuedSkillSession(h.dir, queued),
			message: "/skill:execute-plan README/Plans/079-x.md",
			streamingBehavior: "followUp",
			onError: () => {},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			onSkillAdmitted: (skill, queuedMessage) => arming.admitted(skill.name, queuedMessage),
		});
	}

	it("a queued invocation removed before delivery never arms the root", async () => {
		const h = await harness({ parent: routeModel(OPUS), models: [routeModel(SONNET)] });
		const queued = { role: "custom" };
		const onQueue = new Set<object>([queued]);
		const arming = new ManagedSkillArming<object>(
			() => h.root,
			message => onQueue.has(message),
		);
		await queue(h, arming, queued);
		expect(h.root!.armed).toBe(false);
		// The host takes it back off the queue; the run that was going ends without it.
		onQueue.delete(queued);
		arming.observe({ type: "agent_end" });
		arming.observe({ type: "message_end", message: { role: "custom" } });
		expect(h.root!.armed).toBe(false);
	});

	it("a queued invocation arms the root once the agent records it", async () => {
		const h = await harness({ parent: routeModel(OPUS), models: [routeModel(SONNET)] });
		const queued = { role: "custom" };
		const arming = new ManagedSkillArming<object>(
			() => h.root,
			() => true,
		);
		await queue(h, arming, queued);
		arming.observe({ type: "agent_end" });
		expect(h.root!.armed).toBe(false);
		arming.observe({ type: "message_end", message: queued });
		expect(h.root!.armed).toBe(true);
	});
});

describe("barrier order, refusals before spend and follow-ups", () => {
	it("resolves every decision before any before_subagent_spawn hook runs (B1 item 4)", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		let hookCalls = 0;
		const h = await harness({
			parent,
			models: [sonnet, sol],
			policy: { pick: { task: SONNET } },
			hook: () => {
				hookCalls++;
			},
		});
		const result = await h.runTask([{ name: "First" }, { name: "Second", model: SOL }]);
		expect(result.text).toContain("pin-not-trusted");
		expect(hookCalls).toBe(0);
		expect(sends(parent, sonnet, sol)).toBe(0);
	});

	it("an item refused by the executor before its first request settles refused-pre-spend and gives its rows back", async () => {
		const sonnet = routeModel(SONNET);
		const phase = { binding: { path: "README/Plans/079-x.md", phase: 3, digest: "d", rows: 2 } };
		const live: { settings?: Settings } = {};
		let lowerCeiling = true;
		const h = await harness({
			parent: routeModel(OPUS),
			models: [sonnet],
			policy: { pick: { task: SONNET }, level: { task: "high" }, phase },
			// After the policy decided `high`, the ceiling drops: the executor cannot start the item as authorized.
			hook: () => {
				if (lowerCeiling && live.settings) cfgTaskMaxEffort.override(live.settings, Effort.Low);
			},
		});
		live.settings = h.settings;
		await createBeginPlanPhaseTool(h.root!).execute("bind", { path: "README/Plans/079-x.md", phase: 3 }, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		const refused = await h.runTask([{ name: "Lowered", rows: [1] }]);
		expect(refused.text).toContain("not the authorized anthropic/claude-sonnet-5-5:high");
		expect(sonnet.calls).toHaveLength(0);
		expect((await settledHolds(h, 1)).map(op => op.outcome)).toEqual(["refused-pre-spend"]);
		// The row was given back: the next attempt claims row 1 again.
		lowerCeiling = false;
		cfgTaskMaxEffort.override(h.settings, Effort.High);
		expect((await h.runTask([{ name: "Again", rows: [1] }])).isError).toBe(false);
		expect(sonnet.calls).toHaveLength(1);
	});

	it("a follow-up refused before its turn settles refused-pre-spend; a long one renews its holds", async () => {
		const renewal = managedPolicyLimits.liveRenewalMs;
		managedPolicyLimits.liveRenewalMs = 40;
		cleanups.push(() => {
			managedPolicyLimits.liveRenewalMs = renewal;
		});
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent: routeModel(OPUS), models: [sonnet], policy: { pick: { task: SONNET } } });
		expect((await h.runTask([{ name: "Pooled" }])).isError).toBe(false);
		await settledHolds(h, 1);
		const fresh = await reauthorizeManagedSubagent({
			root: h.root!,
			session: h.session,
			childId: "Pooled",
			call: "pool-b2",
			item: "0",
		});
		// A turn carrying an authorization for another level is refused before any request.
		await expect(
			runAuthorizedFollowUp(h.root!, fresh, () =>
				runSubagentFollowUpTurn({
					id: "Pooled",
					agent: AGENTS[0]!,
					message: "Next batch.",
					managedAuthorization: { ...fresh, level: "low" },
				}),
			),
		).rejects.toThrow("does not match");
		const settles = await settledHolds(h, 2);
		expect(settles[1]).toMatchObject({ hold: fresh.holds[0], outcome: "refused-pre-spend" });
		expect(sonnet.calls).toHaveLength(1);
		// A long follow-up keeps its holds live while it runs, then settles them spent.
		await runAuthorizedFollowUp(h.root!, fresh, () => Bun.sleep(200));
		const after = (await settledUntil(h, ops => ops.slice(2).some(op => op.outcome === "spent"))).slice(2);
		expect(after.some(op => op.outcome === "live")).toBe(true);
		// Settlements apply in the order they were made: no renewal lands after the final `spent`.
		await Bun.sleep(4 * managedPolicyLimits.liveRenewalMs);
		expect((await h.ops("settle")).at(-1)?.outcome).toBe("spent");
	});

	it("a renewal still in flight when the follow-up ends applies before its final spent", async () => {
		const renewal = managedPolicyLimits.liveRenewalMs;
		managedPolicyLimits.liveRenewalMs = 40;
		cleanups.push(() => {
			managedPolicyLimits.liveRenewalMs = renewal;
		});
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent: routeModel(OPUS), models: [sonnet], policy: { pick: { task: SONNET } } });
		expect((await h.runTask([{ name: "Pooled" }])).isError).toBe(false);
		await settledHolds(h, 1);
		const fresh = await reauthorizeManagedSubagent({
			root: h.root!,
			session: h.session,
			childId: "Pooled",
			call: "pool-order",
			item: "0",
		});
		await h.setPolicy({ pick: { task: SONNET }, slowLiveMs: 400 });
		// The first renewal starts at 40 ms and applies at ~440 ms; the turn ends at 60 ms.
		await runAuthorizedFollowUp(h.root!, fresh, () => Bun.sleep(60));
		const applied = path.join(h.dir.path(), "applied.jsonl");
		const read = async () =>
			(await Bun.file(applied).text())
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as { hold: string; outcome: string })
				.filter(entry => entry.hold === fresh.holds[0]);
		const deadline = Date.now() + 10_000;
		while (!(await read()).some(entry => entry.outcome === "spent") && Date.now() < deadline) await Bun.sleep(25);
		await Bun.sleep(600);
		expect((await read()).map(entry => entry.outcome)).toEqual(["live", "spent"]);
	});

	it("a specialist's follow-up turn keeps working without an authorization", async () => {
		const sol = routeModel(SOL);
		const h = await harness({ parent: routeModel(OPUS), models: [sol] });
		expect((await h.runTask([{ name: "Specialist", agent: "computer-use" }])).isError).toBe(false);
		const followUp = await runSubagentFollowUpTurn({
			id: "Specialist",
			agent: AGENTS.find(agent => agent.name === "computer-use")!,
			message: "Another step.",
		});
		expect(followUp.exitCode).toBe(0);
		expect(sol.calls).toHaveLength(2);
		expect(await h.ops()).toHaveLength(0);
	});
});

// The Borg checkout whose real `borg model policy` the contract tests run (override with BORG_POLICY_CHECKOUT).
const BORG_CHECKOUT = process.env.BORG_POLICY_CHECKOUT ?? path.join(os.homedir(), "Documents/GitHub/Borg");
const BORG_CLI = path.join(BORG_CHECKOUT, "apps/cli/bin/borg");
const BORG_FIXTURES = path.join(BORG_CHECKOUT, "apps/cli/tests/fixtures");
const borgCheckoutPresent = existsSync(BORG_CLI);

/**
 * Contract drift guard: paired workers against the real `borg model policy` from the Borg checkout.
 * Skipped only when that checkout is absent on this machine.
 */
describe.skipIf(!borgCheckoutPresent)(
	`real Borg policy CLI (${borgCheckoutPresent ? BORG_CLI : `skipped: ${BORG_CLI} is absent`})`,
	() => {
		const PLAN = "README/Plans/101-policy.md";
		const SOL_62 = "openai-codex/gpt-6.2-sol";
		const gitEnv = {
			...Bun.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		};

		/** A real-policy harness with the fixture plan committed in its worktree and phase 1 bound. */
		async function boundHarness(models: MockModel[], sessionAgents: AgentDefinition[] = []) {
			const storeDir = await TempDir.create("omp-borg-store-");
			cleanups.push(() => storeDir.remove());
			const store = storeDir.join("routing.sqlite");
			// Reviews require attributable authorship, even before the first row has an author.
			const rootId = crypto.randomUUID();
			await Bun.write(
				storeDir.join(".borg/omp/sessions.json"),
				JSON.stringify([
					{
						ompSessionFile: `/fixture/date_${rootId}.jsonl`,
						modelId: ASTRA,
						authorRoutes: [SOL_62],
					},
				]),
			);
			const fixture = (await Bun.file(path.join(BORG_FIXTURES, "model-preferences.json")).json()) as {
				tasks: Array<{ id: string; tiers?: Record<string, string[]> }>;
			};
			const general = fixture.tasks.find(task => task.id === "software-engineering");
			general!.tiers!.A = [...general!.tiers!.A!, "GLM 5.3", "DeepSeek V4.1 Flash"];
			const catalogPath = storeDir.join("model-preferences.json");
			await Bun.write(catalogPath, JSON.stringify(fixture));
			const h = await harness({
				rootId,
				parent: routeModel(ASTRA),
				models,
				sessionAgents,
				policyArgv: [
					"/usr/bin/env",
					`HOME=${storeDir.path()}`,
					BORG_CLI,
					"model",
					"policy",
					"--catalog",
					catalogPath,
					"--overlay",
					storeDir.join("no-overlay.json"),
					"--store",
					store,
					"--protocol",
					"2",
				],
			});
			const cwd = h.session.cwd;
			await Bun.write(
				path.join(cwd, PLAN),
				await Bun.file(path.join(BORG_FIXTURES, "plan-assignments/101-four-column.md")).text(),
			);
			await Bun.$`git init -q && git add . && git commit -q -m plan`.cwd(cwd).env(gitEnv).quiet();

			// op: "phase" (Phase 1 of the fixture: one Hard / high software-engineering row).
			const bound = await createBeginPlanPhaseTool(h.root!).execute("bind", { path: PLAN, phase: 1 }, undefined, {
				sessionManager: { getCwd: () => cwd },
			} as never);
			expect(bound.details).toMatchObject({ path: PLAN, phase: 1, outstanding: [1] });
			return { h, store };
		}

		it("rejects mixed reviews atomically, then serves a row and pin before an independent reviewer", async () => {
			const sonnet = routeModel(SONNET);
			const opus = routeModel(OPUS);
			const sol = routeModel(SOL_62);
			const glm = routeModel("lunaroute/glm-5.3");
			const deepseek = routeModel("lunaroute/deepseek-4.1-flash");
			const mention: AgentDefinition = {
				...testAgent("opus-mention"),
				model: [`${OPUS}:high`],
				thinkingLevel: Effort.High,
				source: "user",
			};
			const { h, store } = await boundHarness([sonnet, opus, sol, glm, deepseek], [mention]);

			const mixed = await h.runTask([
				{ name: "Row", rows: [1] },
				{ name: "Review", agent: "second-opinion-reviewer" },
				{ name: "Pinned", agent: "opus-mention" },
			]);
			expect(mixed.text).toContain("separate batch");
			expect(sends(sonnet, opus, sol, glm, deepseek)).toBe(0);
			const result = await h.runTask([
				{ name: "Write", rows: [1] },
				{ name: "Exact", agent: "opus-mention" },
			]);
			expect(result.isError, result.text).toBe(false);
			const review = await h.runTask([
				{ name: "ReadBackA", agent: "second-opinion-reviewer" },
				{ name: "ReadBackB", agent: "second-opinion-reviewer" },
			]);
			expect(review.isError, review.text).toBe(false);
			expect(sends(glm, deepseek)).toBe(2);
			expect(sends(sonnet, sol)).toBe(0);
			expect(sends(sonnet, opus, sol, glm, deepseek)).toBe(4);
			expect(reasoningOf(opus)).toContain(Effort.High);

			// op: "settle": every hold the batch reserved ends spent in Borg's store.
			const db = new Database(store, { readonly: true });
			cleanups.push(() => db.close());
			const states = () => db.query<{ state: string }, []>("SELECT state FROM holds").all();
			for (const deadline = Date.now() + 15_000; ;) {
				const rows = states();
				if ((rows.length === 4 && rows.every(row => row.state === "spent")) || Date.now() > deadline) break;
				await Bun.sleep(100);
			}
			expect(states().map(row => row.state)).toEqual(["spent", "spent", "spent", "spent"]);
		}, 60_000);

		it("decides a reviewer-only batch while the bound phase's row is still unclaimed", async () => {
			const sonnet = routeModel(SONNET);
			const opus = routeModel(OPUS);
			const sol = routeModel(SOL_62);
			const glm = routeModel("lunaroute/glm-5.3");
			const deepseek = routeModel("lunaroute/deepseek-4.1-flash");
			const { h } = await boundHarness([sonnet, opus, sol, glm, deepseek]);

			const result = await h.runTask([
				{ name: "ReviewA", agent: "second-opinion-reviewer" },
				{ name: "ReviewB", agent: "second-opinion-reviewer" },
			]);
			expect(result.text).not.toContain("missing row inventory");
			expect(result.isError, result.text).toBe(false);
			expect(sol.calls).toHaveLength(0);
			expect(sends(sonnet, opus, sol, glm, deepseek)).toBe(2);

			// The reviewer claimed nothing: the phase's row is still the next one to claim.
			const row = await h.runTask([{ name: "Row", rows: [1] }]);
			expect(row.isError).toBe(false);
			expect(sends(sonnet, opus, sol, glm, deepseek)).toBe(3);
		}, 60_000);

		it("omits coordinatorEdited when clean and sends coordinatorEdited: true after a direct parent edit in the bound phase", async () => {
			const policyDir = await TempDir.create("omp-coord-edited-");
			cleanups.push(() => policyDir.remove());
			const script = policyDir.join("policy-v2.js");
			const opsPath = policyDir.join("ops.jsonl");
			const wrapper = policyDir.join("borg-policy-v2");
			await Bun.write(
				script,
				`const fs = require("node:fs");
(async () => {
	const input = JSON.parse(await Bun.stdin.text());
	fs.appendFileSync(${JSON.stringify(opsPath)}, JSON.stringify(input) + "\\n");
	if (input.op === "settle") {
		const state = input.outcome === "refused-pre-spend" ? "released" : input.outcome;
		return process.stdout.write(JSON.stringify({ protocol: 2, hold: input.hold, state, changed: true }));
	}
	const decisions = input.items.map((item, i) => {
		const offer = input.agents[item.agent].offers[0];
		return {
			item: item.item,
			offer: offer.offer,
			harness: offer.harness,
			route: offer.route,
			level: offer.levels.includes("medium") ? "medium" : offer.levels[0],
			pool: offer.pool,
			hold: "h-" + input.call + "-" + i,
			holds: ["h-" + input.call + "-" + i],
			class: "reviews",
			tier: "B",
			reason: "board-order",
		};
	});
	process.stdout.write(JSON.stringify({ protocol: 2, decisions }));
})();`,
			);
			await Bun.write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
			await fs.chmod(wrapper, 0o755);

			const sonnet = routeModel(SONNET);
			const opus = routeModel(OPUS);
			const h = await harness({
				parent: opus,
				models: [sonnet],
				policyArgv: [wrapper, "--protocol", "2"],
			});
			const cwd = h.session.cwd;
			const binding = {
				cwd,
				path: "README/Plans/098-test.md",
				phase: 2,
				digest: "d".repeat(64),
				generation: 1,
				ordinals: [1],
			};
			h.root!.bindPhase(binding, []);
			const readDispatches = async () =>
				(await Bun.file(opsPath).text())
					.trim()
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as Record<string, unknown>)
					.filter(op => op.op === "dispatch");

			await h.runTask([{ name: "CleanReview", agent: "second-opinion-reviewer" }]);
			expect((await readDispatches()).at(-1)?.coordinatorEdited).toBeUndefined();

			h.root!.markCoordinatorEditedForPath(`${cwd}/src/index.ts`, cwd);
			expect(h.root!.coordinatorEdited(binding)).toBe(true);

			await h.runTask([{ name: "EditedReview", agent: "second-opinion-reviewer" }]);
			expect((await readDispatches()).at(-1)?.coordinatorEdited).toBe(true);
		}, 30_000);
	},
);

describe("strict (harness, route) pairing", () => {
	it("rejects an OMP offer carrying an acp: route", () => {
		expect(() =>
			authorizationsFromAnswer(
				{
					protocol: 2,
					decisions: [
						{
							item: "0",
							offer: "offer-bad",
							harness: "omp",
							route: "acp:antigravity/gemini-4-neon",
							level: "medium",
							pool: null,
							hold: "h-1",
							holds: ["h-1"],
						},
					],
				},
				{
					root: "r1",
					cwd: "/tmp/w",
					call: "c1",
					attempt: 1,
					items: [
						{
							item: "0",
							agent: "reviewer",
							offers: [
								{
									offer: "offer-bad",
									harness: "omp",
									route: "acp:antigravity/gemini-4-neon",
									displayName: "Bad",
									levels: ["medium"],
									pool: null,
								},
							],
						},
					],
				},
			),
		).toThrow(/OMP offer has ACP route/);
	});
});
