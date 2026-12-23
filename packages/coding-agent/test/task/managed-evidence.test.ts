/**
 * Plan 079 Phase 4 (contract §1, §2, §4 and amendment C1): serving evidence, the root-session
 * journal, `end_plan_phase`, and the operator-only grant source for managed offers.
 *
 * Children run through the real executor on scripted mock providers; the routing policy is a fake
 * executable speaking the §2 protocol (never the real Borg CLI) that logs every operation.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { createEndPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/end-plan-phase";
import { judgeServing, managedResultBlock } from "@oh-my-pi/pi-coding-agent/task/managed/evidence";
import type { JournalStore } from "@oh-my-pi/pi-coding-agent/task/managed/journal";
import { buildAgentOffers } from "@oh-my-pi/pi-coding-agent/task/managed/offers";
import { armManagedRootForSkill, ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import type { ManagedPhaseBinding, ManagedRouteAuthorization } from "@oh-my-pi/pi-coding-agent/task/managed/types";
import type { TaskParams, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const SOL = "openai-codex/gpt-6-sol";
const PLAN = "README/Plans/079-x.md";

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
		const offer = config.pick ? offers.find(candidate => candidate.route === config.pick) : offers[0];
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

function routeModel(route: string, responses?: MockResponse[]) {
	const [provider, id] = route.split("/") as [string, string];
	return Object.assign(
		createMockModel({ id, provider, reasoning: true, responses, handler: () => ({ content: ["Done."] }) }),
		{ thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } satisfies ThinkingConfig },
	);
}

function authorization(overrides: Partial<ManagedRouteAuthorization> = {}): ManagedRouteAuthorization {
	return {
		kind: "route",
		offer: "o1",
		root: "root-1",
		cwd: "/w",
		call: "call-1",
		item: "0",
		attempt: 1,
		agent: "task",
		route: SONNET,
		level: "medium",
		pool: null,
		holds: ["h1"],
		...overrides,
	};
}

describe("serving evidence (contract §1)", () => {
	const served = { sessionId: "child-1", served: { route: SONNET, level: "medium", isFallback: false } };
	const settled = { exitCode: 0, aborted: false, error: undefined, managedEvidence: served };

	it("verifies a successful settlement whose primary turn served exactly the authorization", () => {
		expect(judgeServing(authorization(), settled).state).toBe("verified");
		// A model without an effort surface is authorized without a level and must serve without one.
		expect(
			judgeServing(authorization({ level: undefined }), {
				...settled,
				managedEvidence: { sessionId: "c", served: { route: SONNET, isFallback: false } },
			}).state,
		).toBe("verified");
	});

	it("no primary output despite a populated selector is unverified, never verified", () => {
		const verdict = judgeServing(authorization(), { ...settled, managedEvidence: { sessionId: "c", served: null } });
		expect(verdict.state).toBe("unverified");
		expect(judgeServing(authorization(), { ...settled, managedEvidence: undefined }).state).toBe("unverified");
	});

	it("does not convert absent fallback evidence from an older worker to direct service", () => {
		const incomplete = structuredClone(settled);
		Reflect.deleteProperty(incomplete.managedEvidence.served, "isFallback");
		expect(judgeServing(authorization(), incomplete).state).toBe("unverified");
	});

	it.each([
		["another route", { route: OPUS, level: "medium", isFallback: false }],
		["another level", { route: SONNET, level: "high", isFallback: false }],
		["a dropped level", { route: SONNET, isFallback: false }],
		["fallback routing", { route: SONNET, level: "medium", isFallback: true }],
	])("a settlement served on %s is unverified", (_label, route) => {
		const verdict = judgeServing(authorization(), { ...settled, managedEvidence: { sessionId: "c", served: route } });
		expect(verdict.state).toBe("unverified");
	});

	it("a typed failure or cancellation is never verified, whatever the session served", () => {
		expect(judgeServing(authorization(), { ...settled, exitCode: 1, error: "boom" }).state).toBe("failed");
		expect(judgeServing(authorization(), { ...settled, exitCode: 1, aborted: true }).state).toBe("cancelled");
		// Exit 0 with an error is a merge failure: the typed settlement did not succeed.
		expect(judgeServing(authorization(), { ...settled, error: "merge conflict" }).state).toBe("failed");
	});
});

interface Harness {
	root: ManagedRoot;
	session: ToolSession;
	binding(): ManagedPhaseBinding;
	bind(): Promise<void>;
	ops(op?: string): Promise<Array<Record<string, unknown> & { op: string }>>;
	runTask(tasks: Array<Partial<TaskParams> & { name: string; rows?: number[] }>): Promise<{
		text: string;
		isError: boolean;
		details: TaskToolDetails | undefined;
	}>;
	models: MockModel[];
	store: JournalStore & { entries: unknown[] };
}

const AGENTS: AgentDefinition[] = [
	{ ...testAgent("task"), tools: ["read"] },
	{ ...testAgent("reviewer"), tools: ["read"], source: "bundled", model: [SOL] },
];

async function harness(options: {
	parent: MockModel;
	models: MockModel[];
	grants?: string[];
	settings?: Record<string, unknown>;
	rows?: number;
}): Promise<Harness> {
	const run = ++sequence;
	const sourceId = `managed-evidence-${run}`;
	const dir = await TempDir.create("omp-managed-evidence-");
	const auth = await AuthStorage.create(":memory:", { usagePoolKeyPath: dir.join("usage-pool.key") });
	registerMockApi(sourceId);
	const all = [options.parent, ...options.models];
	for (const provider of new Set(all.map(model => model.provider))) auth.keys.setRuntime(provider, "test-key");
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
		"task.perCallModelAllow": options.grants ?? options.models.map(model => `${model.provider}/${model.id}`),
		...options.settings,
	});
	const script = dir.join("fake-policy.js");
	const configPath = dir.join("policy-config.json");
	const wrapper = dir.join("borg-policy");
	await Bun.write(script, FAKE_POLICY);
	await Bun.write(
		configPath,
		JSON.stringify({
			binding: { path: PLAN, phase: 3, difficulty: "Hard", rows: options.rows ?? 2, digest: "digest-1" },
		}),
	);
	await Bun.write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await fs.chmod(wrapper, 0o755);
	const rootId = `root-${run}`;
	const root = new ManagedRoot([wrapper, configPath, dir.path()]);
	const store: JournalStore & { entries: unknown[] } = {
		entries: [],
		appendCustomEntry(customType, data) {
			this.entries.push({ type: "custom", customType, data });
			return String(this.entries.length);
		},
		getEntries() {
			return this.entries;
		},
	};
	root.journal.attach(store);
	root.attach(() => rootId);
	armManagedRootForSkill(root, "execute-plan");
	const cwd = dir.join("worktree");
	await fs.mkdir(cwd, { recursive: true });
	mockDiscovery([...AGENTS]);
	const session = taskSession(undefined, {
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
	return {
		root,
		session,
		store,
		models: all,
		binding: () => root.bindings.get(cwd)!,
		bind: async () => {
			await createBeginPlanPhaseTool(root).execute("bind", { path: PLAN, phase: 3 }, undefined, {
				sessionManager: { getCwd: () => cwd },
			} as never);
		},
		ops: async op => {
			const text = await Bun.file(dir.join("ops.jsonl"))
				.text()
				.catch(() => "");
			const entries = text
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown> & { op: string });
			return op ? entries.filter(entry => entry.op === op) : entries;
		},
		runTask: async tasks => {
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

/** Settlements are fire-and-forget after a run and land in the policy process's log: poll it, bounded. */
async function settledHolds(h: Harness, count: number) {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const settles = await h.ops("settle");
		if (settles.length >= count || Date.now() > deadline) return settles;
		await Bun.sleep(25);
	}
}

const sends = (...models: MockModel[]) => models.reduce((total, model) => total + model.calls.length, 0);

describe("managed task results and the phase journal", () => {
	it("a row served as authorized is verified: the result carries the managed block and the row is covered", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet], rows: 1 });
		await h.bind();
		const result = await h.runTask([{ name: "Row", rows: [1] }]);
		expect(result.isError).toBe(false);
		const managed = result.details?.results[0]?.managed;
		expect(managed).toMatchObject({
			class: "software-engineering",
			tier: "B",
			reason: "board-order",
			chosen: { route: SONNET, level: "medium" },
			served: { route: SONNET, level: "medium" },
			state: "verified",
		});
		expect(managed?.usage).toMatchObject({ requests: 1 });
		// Nothing about quota or accounts reaches the result.
		expect(JSON.stringify(managed)).not.toMatch(/pool|account|percent|credential/i);
		expect(h.root.journal.coverage(h.binding())).toEqual({
			ok: true,
			served: [{ route: SONNET, level: "medium", isFallback: false }],
		});
		expect(sends(sonnet)).toBe(1);
	});

	it("a child that never produced a primary turn serves nothing: unverified or failed, row not covered, replaceable only when failed", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET, [
			{ stopReason: "error", errorMessage: "500 provider exploded", responseStatus: 500 },
		]);
		const h = await harness({ parent, models: [sonnet], rows: 1 });
		await h.bind();
		const failed = await h.runTask([{ name: "Row", rows: [1] }]);
		expect(failed.details?.results[0]?.managed).toMatchObject({ served: null, state: "failed" });
		expect(h.root.journal.coverage(h.binding()).ok).toBe(false);
		// A terminal failed attempt is replaceable: the retry reclaims the row by naming the failed attempt's
		// hold in `replaces` (the policy owns the generation, which only a rebind changes).
		const retried = await h.runTask([{ name: "Row again", rows: [1] }]);
		expect(retried.details?.results[0]?.managed).toMatchObject({ served: { route: SONNET }, state: "verified" });
		const dispatches = await h.ops("dispatch");
		expect(dispatches.map(op => (op.binding as { generation: number }).generation)).toEqual([1, 1]);
		const items = dispatches.map(op => (op.items as { replaces?: string[] }[])[0]!);
		expect(items[0]!.replaces).toBeUndefined();
		expect(items[1]!.replaces).toHaveLength(1);
		expect(h.root.journal.coverage(h.binding()).ok).toBe(true);
	});

	it("a second claim of a covered row is refused: verified rows are never spendable again", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet], rows: 1 });
		await h.bind();
		await h.runTask([{ name: "Row", rows: [1] }]);
		const again = await h.runTask([{ name: "Row again", rows: [1] }]);
		expect(again.isError).toBe(true);
		expect(sends(sonnet)).toBe(1);
	});
});

describe("phase journal state machine (contract §2)", () => {
	const binding = (overrides: Partial<ManagedPhaseBinding> = {}): ManagedPhaseBinding => ({
		cwd: "/w",
		path: PLAN,
		phase: 3,
		digest: "digest-1",
		generation: 1,
		ordinals: [1, 2],
		...overrides,
	});

	function journalOver(store: JournalStore) {
		const root = new ManagedRoot(["/bin/true"]);
		root.journal.attach(store);
		return root.journal;
	}
	const memory = (): JournalStore & { entries: unknown[] } => ({
		entries: [],
		appendCustomEntry(customType, data) {
			this.entries.push({ type: "custom", customType, data });
			return String(this.entries.length);
		},
		getEntries() {
			return this.entries;
		},
	});

	it("replaces only a terminal failed, cancelled or abandoned attempt, bumping its generation and ignoring late frames", () => {
		const journal = journalOver(memory());
		const b = binding();
		const first = journal.beginAttempt({
			binding: b,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization(),
		});
		expect(first.generation).toBe(1);
		// Active: no replacement.
		expect(() =>
			journal.beginAttempt({ binding: b, rows: [1], call: "c2", item: "0", authorization: authorization() }),
		).toThrow(/active|already/);
		expect(journal.settle(first.id, { state: "cancelled", child: "child-a" })).toMatchObject({ applied: true });
		const second = journal.beginAttempt({
			binding: b,
			rows: [1],
			call: "c3",
			item: "0",
			authorization: authorization(),
		});
		expect(second.generation).toBe(2);
		// A late success of the replaced attempt changes nothing.
		expect(
			journal.settle(first.id, {
				state: "verified",
				served: { route: SONNET, level: "medium", isFallback: false },
			}),
		).toMatchObject({ applied: false, state: "cancelled" });
		expect(journal.coverage(b).ok).toBe(false);
		journal.settle(second.id, { state: "verified", served: { route: SONNET, level: "medium", isFallback: false } });
		// Unverified and verified attempts are not replaceable.
		expect(() =>
			journal.beginAttempt({ binding: b, rows: [1], call: "c4", item: "0", authorization: authorization() }),
		).toThrow(/verified|already/);
		const unverified = journal.beginAttempt({
			binding: b,
			rows: [2],
			call: "c5",
			item: "0",
			authorization: authorization(),
		});
		journal.settle(unverified.id, { state: "unverified", served: null });
		expect(() =>
			journal.beginAttempt({ binding: b, rows: [2], call: "c6", item: "0", authorization: authorization() }),
		).toThrow(/unverified|already/);
		expect(journal.coverage(b)).toMatchObject({ ok: false, reason: expect.stringMatching(/row 2.*unverified/) });
	});

	it("an unmatched or missing row is not covered; every row verified at its current generation is", () => {
		const journal = journalOver(memory());
		const b = binding();
		expect(journal.coverage(b)).toMatchObject({ ok: false, reason: expect.stringMatching(/row 1/) });
		const both = journal.beginAttempt({
			binding: b,
			rows: [1, 2],
			call: "c1",
			item: "0",
			authorization: authorization({ rows: [1, 2], holds: ["h1", "h2"] }),
		});
		expect(journal.coverage(b)).toMatchObject({ ok: false, reason: expect.stringMatching(/still running|active/) });
		journal.settle(both.id, { state: "verified", served: { route: SONNET, level: "medium", isFallback: false } });
		expect(journal.coverage(b).ok).toBe(true);
		// Another digest of the same plan phase has its own (empty) coverage.
		expect(journal.coverage(binding({ digest: "digest-2" })).ok).toBe(false);
	});

	it("reopening the same phase after a restart restores coverage, not fresh spendable rows; unknown state pauses", () => {
		const store = memory();
		const before = journalOver(store);
		const b = binding();
		const done = before.beginAttempt({
			binding: b,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization(),
		});
		before.settle(done.id, { state: "verified", served: { route: SONNET, level: "medium", isFallback: false } });
		const inFlight = before.beginAttempt({
			binding: b,
			rows: [2],
			call: "c2",
			item: "0",
			authorization: authorization({ rows: [2] }),
		});
		expect(inFlight.state).toBe("active");

		// Process restart: a new root reads the same session entries.
		const after = journalOver(store);
		const restored = after.restore(b);
		expect(restored.claimed).toEqual([1, 2]);
		expect(restored.pause).toMatch(/row 2/);
		expect(after.coverage(b).ok).toBe(false);
		// The in-flight attempt of a dead process is unknown, not replaceable.
		expect(() =>
			after.beginAttempt({
				binding: b,
				rows: [2],
				call: "c3",
				item: "0",
				authorization: authorization({ rows: [2] }),
			}),
		).toThrow(/unknown|already/);
		// A failed attempt is replaceable after a restart and its row is spendable again.
		const failedStore = memory();
		const failedBefore = journalOver(failedStore);
		const failed = failedBefore.beginAttempt({
			binding: b,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization(),
		});
		failedBefore.settle(failed.id, { state: "failed", reason: "boom" });
		expect(journalOver(failedStore).restore(b)).toEqual({ claimed: [], pause: undefined });
	});
});

describe("end_plan_phase (contract §4)", () => {
	it("disarms the root, releases outstanding holds by spend state and ignores late settlements", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet], rows: 2 });
		await h.bind();
		const b = h.binding();
		const unspent = h.root.journal.beginAttempt({
			binding: b,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization({ rows: [1], holds: ["hold-unspent"] }),
		});
		const spent = h.root.journal.beginAttempt({
			binding: b,
			rows: [2],
			call: "c2",
			item: "0",
			authorization: authorization({ rows: [2], holds: ["hold-spent"] }),
		});
		h.root.journal.markSpent(spent.id);
		expect(h.root.armed).toBe(true);

		const result = await createEndPlanPhaseTool(h.root).execute("end", {}, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		expect(result.content.map(block => (block.type === "text" ? block.text : "")).join("")).toMatch(
			/ended|released/i,
		);
		expect(h.root.armed).toBe(false);
		expect(h.root.bindings.size).toBe(0);
		const settles = (await settledHolds(h, 2)).map(op => [op.hold, op.outcome]);
		expect(settles).toEqual(
			expect.arrayContaining([
				["hold-unspent", "refused-pre-spend"],
				["hold-spent", "abandoned"],
			]),
		);
		// The old children's late frames change nothing.
		expect(
			h.root.journal.settle(spent.id, {
				state: "verified",
				served: { route: SONNET, level: "medium", isFallback: false },
			}),
		).toMatchObject({ applied: false, state: "abandoned" });
		expect(h.root.journal.settle(unspent.id, { state: "failed" })).toMatchObject({ applied: false });
		// With the root disarmed and no phase bound, row work is refused again.
		const refused = await h.runTask([{ name: "Row", rows: [1] }]);
		expect(refused.isError).toBe(true);
		expect(sends(sonnet)).toBe(0);
	});

	it("takes no arguments and still disarms a root whose policy is blocked", async () => {
		const root = new ManagedRoot({ blocked: "borg is missing" });
		root.attach(() => "root-blocked");
		armManagedRootForSkill(root, "execute-plan");
		const tool = createEndPlanPhaseTool(root);
		expect(tool.name).toBe("end_plan_phase");
		await tool.execute("end", {}, undefined, { sessionManager: { getCwd: () => "/w" } } as never);
		expect(root.armed).toBe(false);
		root.detach();
	});
});

describe("managed offers: every available chat model, narrowed only by task.perCallModelAllow", () => {
	it("offers the allowed routes, whatever the roles, frontmatter or parent say", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const sol = routeModel(SOL);
		const h = await harness({
			parent,
			models: [sonnet, sol],
			grants: [SONNET],
			settings: { modelRoles: { smol: SOL, slow: OPUS, default: OPUS } },
		});
		for (const name of ["task", "reviewer"]) {
			const agent = AGENTS.find(candidate => candidate.name === name)!;
			const policy = await resolveEffectiveSubagentPolicy({
				session: h.session,
				invocationKind: "task",
				assignment: "Answer briefly.",
				agent: agent.name,
			});
			expect((await buildAgentOffers(h.session, policy)).map(offer => offer.route)).toEqual([SONNET]);
		}
	});

	it("an allowlist that admits nothing pauses every managed call with the remedy, and nothing is sent", async () => {
		const parent = routeModel(OPUS);
		const sonnet = routeModel(SONNET);
		const h = await harness({ parent, models: [sonnet], grants: ["mock/none"] });
		const result = await h.runTask([{ name: "Ordinary" }]);
		expect(result.isError).toBe(true);
		expect(result.text).toMatch(/no-grant/);
		expect(result.text).toContain("task.perCallModelAllow");
		const dispatch = (await h.ops("dispatch"))[0]!;
		expect((dispatch.agents as Record<string, { offers: unknown[] }>).task!.offers).toEqual([]);
		expect(sends(parent, sonnet)).toBe(0);
	});
});

describe("durable attempt childTranscript and coordinatorEdited persistence", () => {
	it("preserves childTranscript and coordinatorEdited across journal reattach", async () => {
		const entries: unknown[] = [];
		const store: JournalStore = {
			appendCustomEntry(customType, data) {
				entries.push({ type: "custom", customType, data });
				return String(entries.length);
			},
			getEntries: () => entries,
		};
		const binding: ManagedPhaseBinding = {
			cwd: "/w",
			path: PLAN,
			phase: 2,
			digest: "d".repeat(64),
			generation: 1,
			ordinals: [1],
		};
		const first = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		first.journal.attach(store);
		first.bindPhase(binding, []);
		const attempt = first.journal.beginAttempt({
			binding,
			rows: [1],
			call: "c-rec",
			item: "0",
			authorization: authorization({ rows: [1] }),
		});
		await first.journal.assignChild(attempt.id, "agent-1", "child-sess-1", "/tmp/child-1.jsonl");
		first.journal.markCoordinatorEdited(binding);
		first.journal.settle(attempt.id, {
			state: "verified",
			served: { route: SONNET, level: "medium", isFallback: false },
			child: "child-sess-1",
		});

		const reopened = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		reopened.journal.attach(store);
		expect(reopened.journal.attempt(attempt.id)?.childTranscript).toBe("/tmp/child-1.jsonl");
		expect(reopened.coordinatorEdited(binding)).toBe(true);
	});

	it("managedResultBlock emits spendPossible and configuredRoute when present", () => {
		const block = managedResultBlock(
			authorization(),
			"cancelled",
			{
				requests: 0,
				usage: undefined,
				managedEvidence: {
					sessionId: "",
					served: null,
					configuredRoute: "acp:antigravity/gemini-4-neon",
				},
			},
			false,
		);
		expect(block.spendPossible).toBe(false);
		expect(block.configuredRoute).toBe("acp:antigravity/gemini-4-neon");
		expect(block.served).toBeNull();
	});

	it("execute-plan-lite arms managed roots", () => {
		const root = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		expect(root.armed).toBe(false);
		armManagedRootForSkill(root, "execute-plan-lite");
		expect(root.armed).toBe(true);
	});

	it("begin_plan_phase tool forwards confirmedExit: true on rebind when no children are active", async () => {
		const h = await harness({ parent: routeModel(OPUS), models: [routeModel(SONNET)] });
		await createBeginPlanPhaseTool(h.root).execute("rebind-ok", { path: PLAN, phase: 3, rebind: true }, undefined, {
			sessionManager: { getCwd: () => h.session.cwd },
		} as never);
		const phases = await h.ops("phase");
		expect(phases.at(-1)).toMatchObject({ op: "phase", rebind: true, confirmedExit: true });
	});
});
