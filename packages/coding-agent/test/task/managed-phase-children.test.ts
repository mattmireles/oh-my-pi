/**
 * Plan 079 Phase 4 audit fixes with real children (§1, §4): ending the phase stops a child that has not
 * sent yet, the coordinator-visible task result carries the managed block, and the credential a child's
 * request resolved is the serving evidence of its subscription. Children run through the real executor
 * and `createAgentSession` on scripted mock providers; the routing policy is a fake executable.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { OAuthCredential } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { attachManagedBlock } from "@oh-my-pi/pi-coding-agent/task/managed/dispatch";
import { createEndPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/end-plan-phase";
import { armManagedRootForSkill, ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import type { TaskParams, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";
import { authorization, memoryStore, PLAN, SONNET } from "./managed-phase-fixture";

const OPUS = "anthropic/claude-opus-5-5";

const FAKE_POLICY = `
const fs = require("node:fs");
const [configPath, dir] = process.argv.slice(2);
(async () => {
	const input = JSON.parse(await Bun.stdin.text());
	const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
	fs.appendFileSync(dir + "/ops.jsonl", JSON.stringify(input) + "\\n");
	const reply = value => process.stdout.write(JSON.stringify({ protocol: 1, ...value }));
	if (input.op === "phase") return reply({ binding: config.binding });
	if (input.op === "settle") return reply({ state: input.outcome, changed: true });
	const decisions = [];
	for (const item of input.items) {
		const offers = input.agents[item.agent].offers;
		const offer = offers[0];
		if (!offer) return reply({ refused: { reason: "no-grant: no eligible route for " + item.agent } });
		const level = offer.levels.length === 0 ? undefined : offer.levels.includes("medium") ? "medium" : offer.levels[0];
		const holds = (item.rows ?? [0]).map(row => "h-" + input.call + "-" + item.item + "-" + row);
		decisions.push({ item: item.item, offer: offer.offer, route: offer.route, level, pool: offer.pool, hold: holds[0], holds, class: "software-engineering", tier: "B", reason: "board-order" });
	}
	reply({ decisions });
})();
`;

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

function routeModel(route: string): MockModel {
	const [provider, id] = route.split("/") as [string, string];
	return Object.assign(createMockModel({ id, provider, reasoning: true, handler: () => ({ content: ["Done."] }) }), {
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig,
	});
}

const AGENTS: AgentDefinition[] = [{ ...testAgent("task"), tools: ["read"] }];

async function harness(options: {
	parent: MockModel;
	models: MockModel[];
	setup?: (auth: AuthStorage) => Promise<void>;
}) {
	const run = ++sequence;
	const sourceId = `managed-children-${run}`;
	const dir = await TempDir.create("omp-managed-children-");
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
		"task.perCallModelAllow": options.models.map(model => `${model.provider}/${model.id}`),
	});
	const script = dir.join("fake-policy.js");
	const configPath = dir.join("policy-config.json");
	const wrapper = dir.join("borg-policy");
	await Bun.write(script, FAKE_POLICY);
	await Bun.write(
		configPath,
		JSON.stringify({ binding: { path: PLAN, phase: 3, difficulty: "Hard", rows: 1, digest: "digest-1" } }),
	);
	await Bun.write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await fs.chmod(wrapper, 0o755);
	const rootId = `root-${run}`;
	const root = new ManagedRoot([wrapper, configPath, dir.path()]);
	root.journal.attach(memoryStore());
	root.attach(() => rootId);
	armManagedRootForSkill(root, "execute-plan");
	const cwd = dir.join("worktree");
	await fs.mkdir(cwd, { recursive: true });
	mockDiscovery([...AGENTS]);
	const session: ToolSession = taskSession(undefined, {
		cwd,
		settings,
		authStorage: auth,
		modelRegistry: registry,
		getActiveModel: () => options.parent,
		getActiveModelString: () => `${options.parent.provider}/${options.parent.id}`,
		getSessionId: () => rootId,
		getRootSessionId: () => undefined,
		taskDepth: 0,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => [],
	});
	cleanups.push(async () => {
		root.detach();
		unregisterCustomApis(sourceId);
		auth.close();
		await dir.remove();
	});
	let calls = 0;
	const ctx = { sessionManager: { getCwd: () => cwd } } as never;
	return {
		root,
		auth,
		cwd,
		session,
		bind: () => createBeginPlanPhaseTool(root).execute("bind", { path: PLAN, phase: 3 }, undefined, ctx),
		end: () => createEndPlanPhaseTool(root).execute("end", {}, undefined, ctx),
		ops: async (op: string) =>
			(
				await Bun.file(dir.join("ops.jsonl"))
					.text()
					.catch(() => "")
			)
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown> & { op: string })
				.filter(entry => entry.op === op),
		runTask: async (tasks: Array<Partial<TaskParams> & { name: string; rows?: number[] }>) => {
			const tool = TaskTool.withAgents(session, AGENTS);
			const result = await tool.execute(`call-${run}-${++calls}`, {
				context: "Shared context.",
				tasks: tasks.map(task => ({ solutionSpace: "one fix", task: "Answer briefly.", ...task })),
			} as TaskParams);
			return {
				text: result.content.map(block => (block.type === "text" ? block.text : "")).join(""),
				isError: result.isError === true,
				details: result.details as TaskToolDetails | undefined,
			};
		},
	};
}

describe("end_plan_phase revokes a child that has not sent yet", () => {
	it("a child still starting up when the phase ends sends no request and its hold is released unspent", async () => {
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent: routeModel(OPUS), models: [sonnet] });
		await h.bind();
		// The phase ends while the child session is being built, after its authorization was issued.
		const create = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			await h.end();
			return create(options);
		});
		const result = await h.runTask([{ name: "Row", rows: [1] }]);
		expect(sonnet.calls).toHaveLength(0);
		expect(result.text).toContain('status="cancelled"');
		expect(result.text).toContain('<managed state="abandoned"');
		const deadline = Date.now() + 10_000;
		while ((await h.ops("settle")).length < 1 && Date.now() < deadline) await Bun.sleep(25);
		expect((await h.ops("settle")).map(op => op.outcome)).toEqual(["refused-pre-spend"]);
		expect(h.root.armed).toBe(false);
	});
});

describe("the coordinator-visible task result carries the managed block", () => {
	it("renders state, class, tier, reason, chosen and served route and level, usage; no quota or account", async () => {
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent: routeModel(OPUS), models: [sonnet] });
		await h.bind();
		const result = await h.runTask([{ name: "Row", rows: [1] }]);
		expect(result.isError).toBe(false);
		const line = result.text.split("\n").find(text => text.startsWith("<managed "));
		const usage = result.details!.results[0]!.managed!.usage;
		if (usage === "unknown") throw new Error("a request was sent: usage is known");
		expect(line).toBe(
			`<managed state="verified" class="software-engineering" tier="B" reason="board-order" chosen="${SONNET}:medium" served="${SONNET}:medium" usage="1 request, ${usage.input} in, ${usage.output} out, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write" />`,
		);
		expect(line).not.toMatch(/pool|account|percent|credential/i);
	});

	it("a follow-up turn is judged and carries its own block, and covers no row", () => {
		const settled = {
			exitCode: 0,
			aborted: false,
			error: undefined,
			requests: 2,
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			managedEvidence: { sessionId: "w", served: { route: OPUS, level: "medium", isFallback: false } },
			managed: undefined,
		};
		// Served on a route other than the one the follow-up was authorized for: unverified, and visibly so.
		expect(attachManagedBlock(authorization(), { ...settled }).managed).toMatchObject({
			state: "unverified",
			chosen: { route: SONNET },
			served: { route: OPUS },
			usage: { requests: 2 },
		});
		expect(attachManagedBlock(authorization({ route: OPUS }), { ...settled }).managed).toMatchObject({
			state: "verified",
		});
	});
});

describe("pool evidence through the auth layer", () => {
	const PROVIDER = "unit-pool-evidence";
	const login = (suffix: string): OAuthCredential => ({
		type: "oauth",
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 3_600_000,
		accountId: `acc-${suffix}`,
		email: `${suffix}@example.com`,
	});

	it("a request served on a proven subscription is verified with that subscription's pool, and the block names no pool", async () => {
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});
		const child = routeModel(`${PROVIDER}/claude-sonnet-5-5`);
		let auth: AuthStorage | undefined;
		const h = await harness({
			parent: routeModel(OPUS),
			models: [child],
			setup: async storage => {
				auth = storage;
				await storage.credentials.set(PROVIDER, [login("a")]);
			},
		});
		await h.bind();
		const [stored] = auth!.usage.credentialPools(PROVIDER);
		// The auth layer's login carries the durable row id a resolved request key reports, and a proven pool.
		expect(stored?.pool).toBeString();
		auth!.sessions.restrict(PROVIDER, "probe", [stored!.identityKey!]);
		const resolved = await auth!.keys.getWithCredential(PROVIDER, "probe");
		expect(resolved?.credentialId).toBe(stored!.credentialId);

		const result = await h.runTask([{ name: "Row", rows: [1] }]);
		expect(result.isError).toBe(false);
		expect(result.details?.results[0]?.managed?.state).toBe("verified");
		const attempt = h.root.journal.coverage(h.root.bindings.get(h.cwd)!);
		expect(attempt).toMatchObject({ ok: true });
		expect(result.text).not.toContain(stored!.pool!);
		expect(child.calls.length).toBeGreaterThan(0);
	});
});
