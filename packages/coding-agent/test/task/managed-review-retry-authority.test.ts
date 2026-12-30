/**
 * Protocol 2 `retry` authority is valid only when its class agrees with its role: review roles
 * retry as `reviews` and no other role does. Review slots are rowless (one `hold`, no `rows` or
 * `holds` on the wire), as the CLI emits them. Checked on the answer the policy returns, no provider.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { providerRejection } from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	HostExecClient,
	RpcHostExecOffer,
	RpcHostExecPrepareParams,
	RpcHostExecRunParams,
	RpcHostExecTerminalReply,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/host-exec";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	authorizationsFromAnswer,
	ManagedSessionGate,
	type DispatchContext,
} from "@oh-my-pi/pi-coding-agent/task/managed/authorization";
import {
	finishManagedSpawn,
	type PreparedManagedSpawn,
	replaceRejectedSpawn,
} from "@oh-my-pi/pi-coding-agent/task/managed/dispatch";
import { runHostExecAntigravitySubprocess } from "@oh-my-pi/pi-coding-agent/task/managed/host-exec-runner";
import { parseSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/managed/policy-argv";
import { ManagedRoot, managedRootById } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import type {
	ManagedAuthorization,
	ManagedOffer,
	ManagedRouteAuthorization,
} from "@oh-my-pi/pi-coding-agent/task/managed/types";
import { prepareManagedSubagents } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { cfgTaskPerCallModelAllow } from "@oh-my-pi/pi-coding-agent/task/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { taskSession, testAgent } from "../helpers/Ucodingagen10";
import { memoryStore } from "./managed-phase-fixture";

const DIGEST = "a".repeat(64);
const ROUTES = ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"];
/** An explicitly ranked LunaRoute offer: a review board may rank it, a non-review terminal fallback may not retry on it. */
const LUNA = "lunaroute/glm-5.3";

/** One call with one item offered only `route` as `offer-0`, optionally claiming plan `rows`. */
function routedContext(route: string, agent: string, rows?: number[]): DispatchContext {
	const ctx = context(agent);
	ctx.items[0]!.offers = [
		{
			offer: "offer-0",
			harness: "omp",
			route,
			displayName: route,
			levels: ["high"],
			pool: null,
		} satisfies ManagedOffer,
	];
	if (rows) ctx.items[0]!.rows = rows;
	return ctx;
}

/** One call with one item per agent; item `i` is offered `ROUTES[i]` as `offer-i`. */
function context(...agents: string[]): DispatchContext {
	return {
		root: "root-1",
		cwd: "/tmp/worktree",
		call: "call-1",
		attempt: 1,
		items: agents.map((agent, i) => ({
			item: String(i),
			agent,
			offers: [
				{
					offer: `offer-${i}`,
					harness: "omp",
					route: ROUTES[i]!,
					displayName: ROUTES[i]!,
					levels: ["high"],
					pool: null,
				} satisfies ManagedOffer,
			],
		})),
	};
}

/** A decision for item `i` at `tier`, retrying as its own class at that tier unless overridden. */
function decision(i: number, tier: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		item: String(i),
		offer: `offer-${i}`,
		harness: "omp",
		route: ROUTES[i],
		pool: null,
		level: "high",
		class: "reviews",
		tier,
		reason: "Reviews: ranked independent routes",
		hold: `h-${i}`,
		retry: { digest: DIGEST, tiers: [tier] },
		...overrides,
	};
}

const answer = (...decisions: Record<string, unknown>[]): Record<string, unknown> => ({ protocol: 2, decisions });

describe("protocol 2 replacement authority follows the role's class", () => {
	it("phase-review-first keeps tier B, digest, offer and route on one rowless hold", () => {
		const [auth] = authorizationsFromAnswer(answer(decision(0, "B")), context("phase-review-first"));
		expect(auth).toMatchObject({
			kind: "route",
			protocol: 2,
			agent: "phase-review-first",
			offer: "offer-0",
			route: ROUTES[0],
			holds: ["h-0"],
			decision: { class: "reviews", tier: "B" },
			reviewRetry: { digest: DIGEST, tiers: ["B"] },
		});
		expect(auth).not.toHaveProperty("retry");
		expect(auth).not.toHaveProperty("rows");
	});

	it("two rowless frontier-reviewer slots both keep tier S", () => {
		const auths = authorizationsFromAnswer(
			answer(decision(0, "S"), decision(1, "S")),
			context("frontier-reviewer", "frontier-reviewer"),
		);
		expect(auths.map(a => [a.offer, a.holds, a.reviewRetry])).toEqual([
			["offer-0", ["h-0"], { digest: DIGEST, tiers: ["S"] }],
			["offer-1", ["h-1"], { digest: DIGEST, tiers: ["S"] }],
		]);
		expect(auths.map(a => a.retry)).toEqual([undefined, undefined]);
	});

	it("implementation traffic keeps its rows, non-review class and tier A", () => {
		const ctx = context("task");
		ctx.items[0]!.rows = [1];
		const [auth] = authorizationsFromAnswer(
			answer(decision(0, "A", { class: "software-engineering", rows: [1] })),
			ctx,
		);
		expect(auth).toMatchObject({
			rows: [1],
			holds: ["h-0"],
			decision: { class: "software-engineering", tier: "A" },
			retry: { digest: DIGEST, tiers: ["A"] },
		});
	});

	it.each([
		["a non-review role claiming reviews", ["task"], { class: "reviews" }],
		["a phase review role claiming software-engineering", ["phase-review-first"], { class: "software-engineering" }],
		[
			"a frontier review role claiming software-engineering",
			["frontier-reviewer"],
			{ class: "software-engineering" },
		],
		["a short digest", ["phase-review-first"], { retry: { digest: "a".repeat(63), tiers: ["B"] } }],
		["an upper-case digest", ["phase-review-first"], { retry: { digest: "A".repeat(64), tiers: ["B"] } }],
		["a tier outside the board", ["phase-review-first"], { tier: "Z", retry: { digest: DIGEST, tiers: ["Z"] } }],
		["a first tier that is not the decision's", ["phase-review-first"], { retry: { digest: DIGEST, tiers: ["S"] } }],
		["two tiers for one hold", ["phase-review-first"], { retry: { digest: DIGEST, tiers: ["B", "A"] } }],
	] as const)("refuses %s", (_label, agents, overrides) => {
		expect(() => authorizationsFromAnswer(answer(decision(0, "B", overrides)), context(...agents))).toThrow(
			"invalid replacement authority",
		);
	});

	it("refuses a review retry on a pinned slot", () => {
		const ctx = context("phase-review-first");
		ctx.items[0]!.pin = ROUTES[0];
		expect(() => authorizationsFromAnswer(answer(decision(0, "B")), ctx)).toThrow("invalid replacement authority");
	});

	it.each([
		["second-opinion-reviewer", "A"],
		["second-opinion-lite-reviewer", "B"],
		["second-opinion-hardcore-reviewer", "S"],
		["intent-reviewer", "C"],
	] as const)("%s keeps a ranked LunaRoute review route's reviewRetry, never retry", (agent, tier) => {
		const [auth] = authorizationsFromAnswer(
			answer(decision(0, tier, { route: LUNA, class: "reviews" })),
			routedContext(LUNA, agent),
		);
		expect(auth).toMatchObject({
			route: LUNA,
			agent,
			holds: ["h-0"],
			decision: { class: "reviews", tier },
			reviewRetry: { digest: DIGEST, tiers: [tier] },
		});
		expect(auth).not.toHaveProperty("retry");
		expect(auth).not.toHaveProperty("rows");
	});

	it("refuses a non-review retry on a LunaRoute terminal route", () => {
		expect(() =>
			authorizationsFromAnswer(
				answer(decision(0, "A", { route: LUNA, class: "software-engineering" })),
				routedContext(LUNA, "task"),
			),
		).toThrow("invalid replacement authority");
	});

	it("refuses a review retry on a claimed plan row", () => {
		const ctx = routedContext(LUNA, "second-opinion-reviewer", [1]);
		expect(() => authorizationsFromAnswer(answer(decision(0, "B", { route: LUNA, rows: [1] })), ctx)).toThrow(
			"invalid replacement authority",
		);
	});

	it("refuses a review slot that forges plan rows it never claimed", () => {
		expect(() =>
			authorizationsFromAnswer(
				answer(decision(0, "B", { route: LUNA, rows: [1] })),
				routedContext(LUNA, "second-opinion-reviewer"),
			),
		).toThrow("mismatched binding or holds");
	});
});

const BORG_ROOT = process.env.BORG_POLICY_CHECKOUT;
const BORG_BIN = BORG_ROOT ? path.join(BORG_ROOT, "apps/cli/bin/borg") : "";
const BORG_CATALOG = BORG_ROOT ? path.join(BORG_ROOT, "apps/cli/tests/fixtures/model-preferences.json") : "";
const HAS_BORG_POLICY = Boolean(BORG_ROOT && fs.existsSync(BORG_BIN));

/** Synthetic root session id shared by the fixture session and settlement assertions. */
const REVIEW_ROOT_SESSION = "review-root-session";
const engineCleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const done of engineCleanups.splice(0).reverse()) await done();
});

function expectPrepared(items: readonly PreparedManagedSpawn[]): PreparedManagedSpawn {
	const item = items[0];
	if (!item) throw new Error("Expected at least one prepared managed spawn.");
	return item;
}

function expectRouteAuth(auth: ManagedAuthorization | undefined): ManagedRouteAuthorization {
	if (auth?.kind !== "route") {
		throw new Error(`Expected route authorization, got ${auth?.kind ?? "undefined"}.`);
	}
	return auth;
}

function expectLast<T>(items: readonly T[]): T {
	const item = items.at(-1);
	if (item === undefined) throw new Error("Expected at least one recorded item.");
	return item;
}

function buildReviewModels() {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const models = [
		buildModel({
			provider: "openai-codex",
			id: "gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			api: "openai-codex-responses",
			baseUrl: "https://api.openai.test/v1",
			reasoning: true,
			input: ["text"],
			cost,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
			contextWindow: 128_000,
			maxTokens: 16_384,
		}),
		buildModel({
			provider: "anthropic",
			id: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.test",
			reasoning: true,
			input: ["text"],
			cost,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
			contextWindow: 200_000,
			maxTokens: 16_384,
		}),
		buildModel({
			provider: "cursor",
			id: "grok-4.7-fast",
			name: "Grok 4.7 Fast",
			api: "cursor-agent",
			baseUrl: "https://api.cursor.test",
			reasoning: true,
			input: ["text"],
			cost,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
			contextWindow: 128_000,
			maxTokens: 16_384,
		}),
	];
	return models;
}

const AGY_POOL = createHash("sha256").update("antigravity/native-cli/Gemini Models").digest("hex");
const AGY_HELIUM_OFFER: RpcHostExecOffer = {
	harness: "antigravity",
	route: "acp:antigravity/gemini-helium",
	displayName: "Gemini Helium",
	levels: ["low", "medium", "high"],
	pool: AGY_POOL,
};
const AGY_FRONTIER_OFFER: RpcHostExecOffer = {
	harness: "antigravity",
	route: "acp:antigravity/gemini-4-neon",
	displayName: "Gemini 4 Neon",
	levels: ["low", "medium", "high"],
	pool: AGY_POOL,
};

async function createReviewAuthAndRegistry(dirPath: string) {
	const auth = await AuthStorage.create(path.join(dirPath, "auth.db"));
	engineCleanups.push(() => auth.close());
	vi.spyOn(auth.keys, "prefetchUsage").mockResolvedValue(undefined);
	const models = buildReviewModels();
	const now = Date.now();
	for (const provider of ["openai-codex", "anthropic", "cursor"] as const) {
		await auth.credentials.set(provider, [
			{
				type: "oauth",
				access: `tok-${provider}`,
				refresh: `ref-${provider}`,
				expires: now + 3_600_000,
				accountId: `acct-${provider}`,
			},
		]);
	}
	const registry = new ModelRegistry(auth);
	vi.spyOn(registry, "getAll").mockReturnValue(models);
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return { auth, models, registry };
}

function createPolicyArgv(overlayPath: string, storePath: string) {
	return parseSubagentPolicy(
		JSON.stringify([
			BORG_BIN,
			"model",
			"policy",
			"--catalog",
			BORG_CATALOG,
			"--overlay",
			overlayPath,
			"--store",
			storePath,
			"--protocol",
			"2",
		]),
	);
}

function createMockHostExec(
	hostOffers: RpcHostExecOffer[],
	callbacks?: {
		onHostPrepare?: (params: RpcHostExecPrepareParams) => Promise<{ ok: boolean; error?: string }>;
		onHostRun?: (params: RpcHostExecRunParams) => Promise<RpcHostExecTerminalReply>;
	},
) {
	const preparedCalls: RpcHostExecPrepareParams[] = [];
	const runCalls: RpcHostExecRunParams[] = [];
	const cancelledKeys: string[] = [];
	const hostExec: HostExecClient = {
		isEnabled: true,
		capToken: "cap-test-1",
		inventory: async () => ({
			type: "host_exec_reply",
			id: "inv-test-1",
			state: "offered",
			capToken: "cap-test-1",
			offers: hostOffers,
		}),
		prepare: async params => {
			preparedCalls.push(params);
			const reply = callbacks?.onHostPrepare ? await callbacks.onHostPrepare(params) : { ok: true };
			return {
				type: "host_exec_reply",
				id: `prep-${params.attempt}`,
				state: "prepared",
				...reply,
			};
		},
		run: async params => {
			runCalls.push(params);
			if (callbacks?.onHostRun) return callbacks.onHostRun(params);
			return {
				type: "host_exec_reply",
				id: `run-${params.attempt}`,
				state: "terminal",
				status: "completed",
				output: "Review complete.\n[END VERDICT]",
				spendPossible: true,
				nativeSessionId: "agy-sess-1",
				served: {
					route: params.route,
					level: params.level,
					pool: params.pool,
					attestation: "runtime-readback",
					rawStopReason: "end_turn",
					isFallback: false,
				},
			};
		},
		cancel: (_targetId, requestKey) => {
			if (requestKey) cancelledKeys.push(requestKey);
		},
	};
	return { hostExec, preparedCalls, runCalls, cancelledKeys };
}

async function createReviewEngineFixture(opts: {
	overlayTasks: Record<string, unknown>[];
	settingsOverrides?: Record<string, unknown>;
	projectSettings?: Record<string, unknown>;
	additionalDirectories?: string[];
	hostOffers?: RpcHostExecOffer[];
	onHostPrepare?: (params: RpcHostExecPrepareParams) => Promise<{ ok: boolean; error?: string }>;
	onHostRun?: (params: RpcHostExecRunParams) => Promise<RpcHostExecTerminalReply>;
	/** Omit the session index entry for negative missing-author tests. */
	omitAuthorSession?: boolean;
}) {
	if (!BORG_ROOT || !HAS_BORG_POLICY) {
		throw new Error("BORG_POLICY_CHECKOUT must explicitly point to a paired Borg checkout with apps/cli/bin/borg.");
	}
	const dir = TempDir.createSync("@omp-review-prespend-");
	engineCleanups.push(() => dir.removeSync());
	const fakeHome = path.join(dir.path(), "home");
	const sessionIndexDir = path.join(fakeHome, ".borg", "omp");
	fs.mkdirSync(sessionIndexDir, { recursive: true });
	const parentModelId = "openai-codex/gpt-6.2-sol";
	const rootSessionId = REVIEW_ROOT_SESSION;
	if (!opts.omitAuthorSession) {
		fs.writeFileSync(
			path.join(sessionIndexDir, "sessions.json"),
			JSON.stringify([
				{
					ompSessionFile: `/chat/date_${rootSessionId}.jsonl`,
					modelId: parentModelId,
					authorRoutes: [],
				},
			]),
		);
	}
	const prevHome = Bun.env.HOME;
	Bun.env.HOME = fakeHome;
	engineCleanups.push(() => {
		if (prevHome === undefined) delete Bun.env.HOME;
		else Bun.env.HOME = prevHome;
	});
	const cwd = path.join(dir.path(), "workspace");
	const agentDir = path.join(dir.path(), "agent");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	if (opts.projectSettings) {
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".omp", "settings.json"), JSON.stringify(opts.projectSettings, null, 2));
	}
	const storePath = path.join(dir.path(), "routing.sqlite");
	const overlayPath = path.join(dir.path(), "overlay.json");
	fs.writeFileSync(overlayPath, JSON.stringify({ version: 2, tasks: opts.overlayTasks }));
	const { auth, models, registry } = await createReviewAuthAndRegistry(dir.path());

	const settings = await Settings.loadIsolated({
		inMemory: false,
		cwd,
		agentDir,
		overrides: {
			"task.perCallModel": "on",
			"task.perCallModelAllow": ["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-5-5", "cursor/grok-4.7-fast"],
			...opts.settingsOverrides,
		},
	});
	// Ensure allowlist is active on operator authority.
	expect(cfgTaskPerCallModelAllow.get(settings.grantAuthority()).length).toBeGreaterThan(0);

	const policyArgv = createPolicyArgv(overlayPath, storePath);
	const root = new ManagedRoot(policyArgv);
	const journalStore = memoryStore();
	root.attach(() => rootSessionId);
	root.attachSession(journalStore);
	engineCleanups.push(() => root.detach());

	const mockHost = createMockHostExec(opts.hostOffers ?? [], {
		onHostPrepare: opts.onHostPrepare,
		onHostRun: opts.onHostRun,
	});
	const { preparedCalls, runCalls, cancelledKeys } = mockHost;
	if (opts.hostOffers) {
		root.hostExec = mockHost.hostExec;
	}

	const reviewerAgent = {
		...testAgent("reviewer"),
		tools: ["read", "grep", "find"],
	};
	const scoutAgent = {
		...testAgent("scout"),
		tools: ["read", "grep", "find"],
	};
	const taskAgent = testAgent("task");
	const session = taskSession(undefined, {
		cwd,
		settings,
		modelRegistry: registry,
		authStorage: auth,
		getRootSessionId: () => rootSessionId,
		getSessionId: () => rootSessionId,
		getActiveModel: () => models[0],
		getActiveModelString: () => parentModelId,
		additionalDirectories: opts.additionalDirectories,
		discoverAgents: async () => ({ agents: [reviewerAgent, scoutAgent, taskAgent] }),
	});

	return {
		dir,
		cwd,
		fakeHome,
		rootSessionId,
		storePath,
		root,
		session,
		settings,
		registry,
		auth,
		models,
		reviewerAgent,
		scoutAgent,
		taskAgent,
		preparedCalls,
		runCalls,
		cancelledKeys,
	};
}

describe.skipIf(!HAS_BORG_POLICY)(
	"managed review pre-spend replacement through engine dispatch, settlement, and gate",
	() => {
		it("refuses dispatch when the originating session author model is missing from the session index", async () => {
			const f = await createReviewEngineFixture({
				omitAuthorSession: true,
				overlayTasks: [
					{
						id: "reviews",
						tiers: { B: ["anthropic/claude-sonnet-5-5"] },
						efforts: { "anthropic/claude-sonnet-5-5": "medium" },
					},
				],
			});
			await expect(
				prepareManagedSubagents({
					root: f.root,
					session: f.session,
					call: "missing-author",
					specs: [
						{
							item: "0",
							request: {
								session: f.session,
								agent: "reviewer",
								invocationKind: "task",
								assignment: "Audit without author entry.",
							},
						},
					],
				}),
			).rejects.toThrow(/cannot verify the author model/i);
		}, 15_000);

		it("replaces two before-spend unavailable review offers to actual success without cycling and records non-quota cooldowns", async () => {
			const f = await createReviewEngineFixture({
				overlayTasks: [
					{
						id: "reviews",
						tiers: {
							B: ["anthropic/claude-sonnet-5-5", "cursor/grok-4.7-fast", "openai-codex/gpt-6.2-sol"],
						},
						efforts: {
							"anthropic/claude-sonnet-5-5": "medium",
							"cursor/grok-4.7-fast": "medium",
							"openai-codex/gpt-6.2-sol": "medium",
						},
					},
				],
			});

			const first = expectPrepared(
				await prepareManagedSubagents({
					root: f.root,
					session: f.session,
					call: "review-chain-3",
					specs: [
						{
							item: "0",
							request: {
								session: f.session,
								agent: "reviewer",
								invocationKind: "task",
								assignment: "Audit this diff.",
							},
						},
					],
				}),
			);
			const auth1 = expectRouteAuth(first.authorization);
			expect(auth1.kind).toBe("route");
			expect(auth1.reviewRetry).toBeDefined();
			expect(auth1.retry).toBeUndefined();
			expect(first.replace).toBeDefined();

			// 1st pre-spend unavailability: model-unavailable -> settles refused-pre-spend + preSpendUnavailable.
			const second = await replaceRejectedSpawn(
				first,
				"child-rev-1",
				"model-unavailable",
				new AbortController().signal,
			);
			const auth2 = expectRouteAuth(second.authorization);
			expect(auth2.attempt).toBe(2);
			expect(auth2.route).not.toBe(auth1.route);
			expect(auth2.reviewRetry?.digest).toBe(auth1.reviewRetry?.digest);
			expect(auth2.retry).toBeUndefined();

			// 2nd pre-spend unavailability: quota-exhausted -> replaces again without revisiting offer 1 or 2.
			const third = await replaceRejectedSpawn(
				second,
				"child-rev-1",
				"quota-exhausted",
				new AbortController().signal,
			);
			const auth3 = expectRouteAuth(third.authorization);
			expect(auth3.attempt).toBe(3);
			expect(auth3.route).not.toBe(auth1.route);
			expect(auth3.route).not.toBe(auth2.route);
			expect(auth3.decision?.reason).toContain("model-unavailable");
			expect(auth3.decision?.reason).toContain("quota-exhausted");

			// 3rd offer succeeds and verifies cleanly.
			const block = await finishManagedSpawn(third, {
				spendPossible: true,
				result: {
					exitCode: 0,
					aborted: false,
					requests: 1,
					usage: {
						input: 120,
						output: 45,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 165,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					managedEvidence: {
						sessionId: "child-rev-1",
						served: {
							route: auth3.route,
							level: auth3.level,
							pool: auth3.pool,
							isFallback: false,
							attestation: "native-stream",
						},
					},
				},
			});
			expect(block?.state).toBe("verified");
			expect(block?.chosen.route).toBe(auth3.route);
			expect(block?.served?.route).toBe(auth3.route);

			// Verify SQLite holds & cooldown reasons: non-quota failures are never mislabeled "quota exhausted".
			const db = new Database(f.storePath, { readonly: true });
			try {
				const holds = db
					.query<{ attempt: number; route: string; state: string; pre_spend_unavailable: number }, []>(
						"SELECT attempt, route, state, pre_spend_unavailable FROM holds ORDER BY attempt",
					)
					.all();
				expect(holds).toEqual([
					{ attempt: 1, route: auth1.route, state: "released", pre_spend_unavailable: 1 },
					{ attempt: 2, route: auth2.route, state: "released", pre_spend_unavailable: 1 },
					{ attempt: 3, route: auth3.route, state: "spent", pre_spend_unavailable: 0 },
				]);
				const cooldowns = db
					.query<{ route: string; reason: string }, []>(
						"SELECT route, reason FROM review_cooldowns ORDER BY route",
					)
					.all();
				const byRoute = new Map(cooldowns.map(c => [c.route, c.reason]));
				expect(byRoute.get(auth1.route)).toBe("model unavailable");
				expect(byRoute.get(auth2.route)).toBe("quota exhausted");
				expect(byRoute.has(auth3.route)).toBe(false);
			} finally {
				db.close();
			}
		}, 15_000);

		it("ManagedSessionGate.replace enforces reviewRetry authority class and rejects cross-class or stale transitions", async () => {
			const f = await createReviewEngineFixture({
				overlayTasks: [{ id: "reviews", tiers: { B: ["anthropic/claude-sonnet-5-5"] } }],
			});
			const baseAuth: ManagedRouteAuthorization = {
				kind: "route",
				protocol: 2,
				harness: "omp",
				offer: "o-1",
				root: REVIEW_ROOT_SESSION,
				cwd: f.cwd,
				call: "c-gate",
				item: "0",
				attempt: 1,
				agent: "reviewer",
				route: "anthropic/claude-sonnet-5-5",
				level: "medium",
				pool: null,
				holds: ["h-1"],
				reviewRetry: { digest: DIGEST, tiers: ["B"] },
			};
			const scope = new SessionAccountPoolScope(f.auth, {}, REVIEW_ROOT_SESSION);
			const gate = new ManagedSessionGate(baseAuth, f.settings, f.root.journal, scope, f.registry);

			// Cross-class transition (reviewRetry -> non-review retry) must be refused.
			expect(() =>
				gate.replace(
					{
						...baseAuth,
						attempt: 2,
						holds: ["h-2"],
						reviewRetry: undefined,
						retry: { digest: DIGEST, tiers: ["B"] },
					},
					() => {},
				),
			).toThrow("Invalid managed attempt transition.");

			// Valid reviewRetry -> reviewRetry transition succeeds.
			expect(() =>
				gate.replace(
					{
						...baseAuth,
						attempt: 2,
						holds: ["h-2"],
						route: "cursor/grok-4.7-fast",
						reviewRetry: { digest: DIGEST, tiers: ["B"] },
					},
					() => {},
				),
			).not.toThrow();

			// Valid reviewRetry -> terminal (Last-Resort / no retry metadata) transition succeeds.
			expect(() =>
				gate.replace(
					{
						...baseAuth,
						attempt: 3,
						holds: ["h-3"],
						route: "openai-codex/gpt-6.2-sol",
						reviewRetry: undefined,
					},
					() => {},
				),
			).not.toThrow();

			// Once terminal (no retry or reviewRetry), further replacement is refused.
			expect(() =>
				gate.replace(
					{
						...baseAuth,
						attempt: 4,
						holds: ["h-4"],
						reviewRetry: { digest: DIGEST, tiers: ["B"] },
					},
					() => {},
				),
			).toThrow("Invalid managed attempt transition.");
		});

		it("never rerolls or cools down on local validation, timeout, post-spend, or ambiguous provider responses", async () => {
			// 1. Ambiguous provider responses (HTTP 500, non-JSON 503) produce no ProviderRejection proof.
			const http500 = new Response(JSON.stringify({ error: { message: "internal error" } }), {
				status: 500,
				headers: { "content-type": "application/json" },
			});
			expect(await providerRejection(http500)).toBeUndefined();
			const nonJson503 = new Response("upstream bad gateway", {
				status: 503,
				headers: { "content-type": "text/plain" },
			});
			expect(await providerRejection(nonJson503)).toBeUndefined();

			// 2. Local validation / timeout / post-spend messages yield no takeRejection proof and no cooldown.
			const f = await createReviewEngineFixture({
				overlayTasks: [
					{
						id: "reviews",
						tiers: { B: ["anthropic/claude-sonnet-5-5", "cursor/grok-4.7-fast"] },
					},
				],
			});
			const prepared = expectPrepared(
				await prepareManagedSubagents({
					root: f.root,
					session: f.session,
					call: "no-reroll-negative",
					specs: [
						{
							item: "0",
							request: {
								session: f.session,
								agent: "reviewer",
								invocationKind: "task",
								assignment: "Audit.",
							},
						},
					],
				}),
			);
			const auth = expectRouteAuth(prepared.authorization);
			const gate = new ManagedSessionGate(auth, f.settings, f.root.journal, undefined, f.registry);
			const emptyUsage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			// Timeout / local validation error without ProviderRejection proof:
			const timeoutMsg: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-5-5",
				usage: emptyUsage,
				stopReason: "error",
				errorMessage: "Request timed out",
				timestamp: Date.now(),
			};
			expect(await gate.takeRejection(timeoutMsg)).toBeUndefined();

			// Post-spend error (non-zero usage / responseId):
			const postSpendMsg: AssistantMessage = {
				...timeoutMsg,
				responseId: "resp_123",
				usage: { ...emptyUsage, input: 100, output: 10, totalTokens: 110 },
			};
			expect(await gate.takeRejection(postSpendMsg)).toBeUndefined();

			// Finishing a timeout/post-spend failure settles spent and writes ZERO review_cooldowns.
			const block = await finishManagedSpawn(prepared, {
				spendPossible: true,
				result: { exitCode: 1, aborted: false, error: "Request timed out", requests: 1, usage: undefined },
			});
			expect(block?.state).toBe("failed");
			const db = new Database(f.storePath, { readonly: true });
			try {
				expect(db.query("SELECT * FROM review_cooldowns").all()).toEqual([]);
			} finally {
				db.close();
			}
		}, 15_000);
	},
);

describe.skipIf(!HAS_BORG_POLICY)("authorized reviewPaths for nonisolated read-only local managed review roles", () => {
	const agyOffer = AGY_HELIUM_OFFER;

	it("carries canonical, prevalidated, immutable reviewPaths to hostExec.prepare and hostExec.run only for authorized nonisolated read-only reviews", async () => {
		const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-review-snap-"));
		engineCleanups.push(() => fs.rmSync(snapDir, { recursive: true, force: true }));
		fs.writeFileSync(path.join(snapDir, "target.ts"), "export const ok = true;\n");
		const canonicalSnap = fs.realpathSync(snapDir);

		const f = await createReviewEngineFixture({
			overlayTasks: [
				{
					id: "reviews",
					tiers: { B: ["acp:antigravity/gemini-helium"] },
					efforts: { "acp:antigravity/gemini-helium": "medium" },
				},
			],
			settingsOverrides: {
				"workspace.additionalDirectories": [snapDir],
			},
			additionalDirectories: [snapDir],
			hostOffers: [agyOffer],
		});

		const prepared = expectPrepared(
			await prepareManagedSubagents({
				root: f.root,
				session: f.session,
				call: "review-paths-auth",
				specs: [
					{
						item: "0",
						request: {
							session: f.session,
							agent: "reviewer",
							invocationKind: "task",
							assignment: "Inspect the snapshot.",
						},
					},
				],
			}),
		);
		const auth = expectRouteAuth(prepared.authorization);
		expect(auth.harness).toBe("antigravity");
		expect(auth.hostExec?.reviewPaths).toEqual([canonicalSnap]);
		expect(Object.isFrozen(auth.hostExec?.reviewPaths)).toBe(true);
		expect(f.preparedCalls).toHaveLength(1);
		expect(expectLast(f.preparedCalls).reviewPaths).toEqual([canonicalSnap]);

		// Execute via hostExec.run and verify the exact same canonical reviewPaths are passed.
		const runResult = await runHostExecAntigravitySubprocess({
			cwd: f.cwd,
			agent: f.reviewerAgent,
			task: "Inspect the snapshot.",
			assignment: "Inspect the snapshot.",
			index: 0,
			id: "rev-child-1",
			rootSessionId: REVIEW_ROOT_SESSION,
			managedAuthorization: auth,
		});
		expect(runResult.exitCode).toBe(0);
		expect(f.runCalls).toHaveLength(1);
		expect(expectLast(f.runCalls).reviewPaths).toEqual([canonicalSnap]);
	}, 15_000);

	it("omits reviewPaths on no-dirs, project-only settings (no-authorization), isolated reviews, scout, and writers", async () => {
		const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-review-unauth-"));
		engineCleanups.push(() => fs.rmSync(snapDir, { recursive: true, force: true }));
		fs.writeFileSync(path.join(snapDir, "target.ts"), "export const ok = true;\n");

		// 1. no-dirs control
		const noDirs = await createReviewEngineFixture({
			overlayTasks: [{ id: "reviews", tiers: { B: ["acp:antigravity/gemini-helium"] } }],
			hostOffers: [agyOffer],
		});
		await prepareManagedSubagents({
			root: noDirs.root,
			session: noDirs.session,
			call: "no-dirs",
			specs: [
				{
					item: "0",
					request: {
						session: noDirs.session,
						agent: "reviewer",
						invocationKind: "task",
						assignment: `Please read ${snapDir}/target.ts`,
					},
				},
			],
		});
		expect(expectLast(noDirs.preparedCalls).reviewPaths).toBeUndefined();

		// 2. no-authorization control: project settings (NOT grantAuthority) + prompt mentioning path
		const projectOnly = await createReviewEngineFixture({
			overlayTasks: [{ id: "reviews", tiers: { B: ["acp:antigravity/gemini-helium"] } }],
			projectSettings: { "workspace.additionalDirectories": [snapDir] },
			additionalDirectories: [snapDir],
			hostOffers: [agyOffer],
		});
		await prepareManagedSubagents({
			root: projectOnly.root,
			session: projectOnly.session,
			call: "project-unauth",
			specs: [
				{
					item: "0",
					request: {
						session: projectOnly.session,
						agent: "reviewer",
						invocationKind: "task",
						assignment: `Please read ${snapDir}/target.ts`,
					},
				},
			],
		});
		expect(expectLast(projectOnly.preparedCalls).reviewPaths).toBeUndefined();

		// 3. Role & isolation boundaries: isolated review, scout (unrelated role), and task (writer)
		const roleGuard = await createReviewEngineFixture({
			overlayTasks: [
				{ id: "reviews", tiers: { B: ["acp:antigravity/gemini-helium"] } },
				{ id: "software-engineering", tiers: { B: ["acp:antigravity/gemini-helium"] } },
			],
			settingsOverrides: { "workspace.additionalDirectories": [snapDir], "task.isolation.enabled": true },
			additionalDirectories: [snapDir],
			hostOffers: [agyOffer],
		});
		await prepareManagedSubagents({
			root: roleGuard.root,
			session: roleGuard.session,
			call: "isolated-review",
			specs: [
				{
					item: "0",
					request: {
						session: roleGuard.session,
						agent: "reviewer",
						invocationKind: "task",
						assignment: "Isolated review.",
						isolation: { requested: true },
					},
				},
			],
		});
		expect(expectLast(roleGuard.preparedCalls).reviewPaths).toBeUndefined();

		await prepareManagedSubagents({
			root: roleGuard.root,
			session: roleGuard.session,
			call: "scout-role",
			specs: [
				{
					item: "0",
					request: {
						session: roleGuard.session,
						agent: "scout",
						invocationKind: "task",
						assignment: "Scout workspace.",
					},
				},
			],
		});
		expect(expectLast(roleGuard.preparedCalls).reviewPaths).toBeUndefined();

		await prepareManagedSubagents({
			root: roleGuard.root,
			session: roleGuard.session,
			call: "writer-role",
			specs: [
				{
					item: "0",
					request: {
						session: roleGuard.session,
						agent: "task",
						invocationKind: "task",
						assignment: "Edit workspace.",
					},
				},
			],
		});
		expect(expectLast(roleGuard.preparedCalls).reviewPaths).toBeUndefined();
	}, 15_000);

	it("rejects unreadable snapshots and ambiguous aliases before spend with zero cooldowns", async () => {
		const unreadableDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-review-unreadable-"));
		engineCleanups.push(() => {
			try {
				fs.chmodSync(unreadableDir, 0o700);
			} catch {}
			fs.rmSync(unreadableDir, { recursive: true, force: true });
		});
		fs.chmodSync(unreadableDir, 0o000);

		const unreadableFixture = await createReviewEngineFixture({
			overlayTasks: [{ id: "reviews", tiers: { B: ["acp:antigravity/gemini-helium"] } }],
			settingsOverrides: { "workspace.additionalDirectories": [unreadableDir] },
			additionalDirectories: [unreadableDir],
			hostOffers: [agyOffer],
		});
		await expect(
			prepareManagedSubagents({
				root: unreadableFixture.root,
				session: unreadableFixture.session,
				call: "unreadable-snap",
				specs: [
					{
						item: "0",
						request: {
							session: unreadableFixture.session,
							agent: "reviewer",
							invocationKind: "task",
							assignment: "Inspect unreadable snapshot.",
						},
					},
				],
			}),
		).rejects.toThrow(/unreadable before dispatch/i);
		expect(unreadableFixture.preparedCalls).toHaveLength(0);
		expect(unreadableFixture.runCalls).toHaveLength(0);
		const db = new Database(unreadableFixture.storePath, { readonly: true });
		try {
			expect(db.query("SELECT * FROM review_cooldowns").all()).toEqual([]);
		} finally {
			db.close();
		}

		// Ambiguous alias: two distinct authorized paths pointing to the same canonical directory.
		const aliasBase = fs.mkdtempSync(path.join(os.tmpdir(), "omp-review-alias-"));
		engineCleanups.push(() => fs.rmSync(aliasBase, { recursive: true, force: true }));
		const realTarget = path.join(aliasBase, "real-snap");
		const linkAlias = path.join(aliasBase, "alias-snap");
		fs.mkdirSync(realTarget, { recursive: true });
		fs.symlinkSync(realTarget, linkAlias);

		const aliasFixture = await createReviewEngineFixture({
			overlayTasks: [{ id: "reviews", tiers: { B: ["acp:antigravity/gemini-helium"] } }],
			settingsOverrides: { "workspace.additionalDirectories": [realTarget, linkAlias] },
			additionalDirectories: [realTarget, linkAlias],
			hostOffers: [agyOffer],
		});
		await expect(
			prepareManagedSubagents({
				root: aliasFixture.root,
				session: aliasFixture.session,
				call: "ambiguous-alias",
				specs: [
					{
						item: "0",
						request: {
							session: aliasFixture.session,
							agent: "reviewer",
							invocationKind: "task",
							assignment: "Inspect aliased snapshot.",
						},
					},
				],
			}),
		).rejects.toThrow(/Ambiguous review path alias/i);
		expect(aliasFixture.preparedCalls).toHaveLength(0);

		// Subject swap between prepare and run (target replaced with symlink) is rejected before hostExec.run.
		const swapBase = fs.mkdtempSync(path.join(os.tmpdir(), "omp-review-swap-"));
		engineCleanups.push(() => fs.rmSync(swapBase, { recursive: true, force: true }));
		const snapA = path.join(swapBase, "snap-a");
		const snapB = path.join(swapBase, "snap-b");
		fs.mkdirSync(snapA, { recursive: true });
		fs.mkdirSync(snapB, { recursive: true });

		const swapFixture = await createReviewEngineFixture({
			overlayTasks: [{ id: "reviews", tiers: { B: ["acp:antigravity/gemini-helium"] } }],
			settingsOverrides: { "workspace.additionalDirectories": [snapA] },
			additionalDirectories: [snapA],
			hostOffers: [agyOffer],
		});
		const prepared = expectPrepared(
			await prepareManagedSubagents({
				root: swapFixture.root,
				session: swapFixture.session,
				call: "swap-before-run",
				specs: [
					{
						item: "0",
						request: {
							session: swapFixture.session,
							agent: "reviewer",
							invocationKind: "task",
							assignment: "Inspect snapA.",
						},
					},
				],
			}),
		);
		const swapAuth = expectRouteAuth(prepared.authorization);
		// Replace snapA with a symlink pointing to snapB before hostExec.run executes.
		fs.rmSync(snapA, { recursive: true, force: true });
		fs.symlinkSync(snapB, snapA);
		const swapResult = await runHostExecAntigravitySubprocess({
			cwd: swapFixture.cwd,
			agent: swapFixture.reviewerAgent,
			task: "Inspect snapA.",
			assignment: "Inspect snapA.",
			index: 0,
			id: "rev-swap-1",
			rootSessionId: swapFixture.rootSessionId,
			managedAuthorization: swapAuth,
		});
		expect(swapResult.exitCode).toBe(1);
		expect(swapResult.error).toMatch(/ambiguous alias changed target/i);
		expect(swapFixture.runCalls).toHaveLength(0);
	}, 15_000);
});

/** Read the persisted session header from a durable `.jsonl` transcript on disk. */
function readTranscriptHeader(file: string): { additionalDirectories?: string[]; cwd?: string } {
	const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
	for (const line of lines) {
		const parsed = JSON.parse(line) as { type?: string; additionalDirectories?: string[]; cwd?: string };
		if (parsed.type === "session") return parsed;
	}
	throw new Error(`No session header found in ${file}`);
}

/** Write a durable transcript in `sessionDir` for `cwd` with optional `additionalDirectories`. */
async function createDurableTranscript(
	cwd: string,
	sessionDir: string,
	options?: { additionalDirectories?: string[] },
): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir);
	if (options?.additionalDirectories?.length) {
		await manager.setAdditionalDirectories(options.additionalDirectories);
	}
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Prior turn before restore." }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-6.2-sol",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected durable transcript file");
	return file;
}

describe.skipIf(!HAS_BORG_POLICY)(
	"production AgentSession switch/restore lifecycle with operator PI_CONFIG_FILES and managed reviewPaths",
	() => {
		async function createProductionReviewSession(opts: {
			cwd?: string;
			sessionDir?: string;
			operatorConfig?: Record<string, unknown>;
			projectSettings?: Record<string, unknown>;
			sessionManagerFactory?: (cwd: string, sessionDir: string) => Promise<SessionManager>;
		}) {
			const dir = TempDir.createSync("@omp-review-prod-switch-");
			engineCleanups.push(() => dir.removeSync());
			const fakeHome = path.join(dir.path(), "home");
			const sessionIndexDir = path.join(fakeHome, ".borg", "omp");
			fs.mkdirSync(sessionIndexDir, { recursive: true });
			const cwd = opts.cwd ?? path.join(dir.path(), "workspace");
			const agentDir = path.join(dir.path(), "agent");
			const sessionDir = opts.sessionDir ?? path.join(dir.path(), "sessions");
			fs.mkdirSync(cwd, { recursive: true });
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(sessionDir, { recursive: true });

			if (opts.projectSettings) {
				fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
				fs.writeFileSync(path.join(cwd, ".omp", "settings.json"), JSON.stringify(opts.projectSettings, null, 2));
			}

			const prevHome = Bun.env.HOME;
			Bun.env.HOME = fakeHome;
			engineCleanups.push(() => {
				if (prevHome === undefined) delete Bun.env.HOME;
				else Bun.env.HOME = prevHome;
			});

			const prevConfigFiles = process.env.PI_CONFIG_FILES;
			engineCleanups.push(() => {
				if (prevConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
				else process.env.PI_CONFIG_FILES = prevConfigFiles;
			});
			if (opts.operatorConfig) {
				const operatorConfigPath = path.join(dir.path(), "operator-config.json");
				fs.writeFileSync(operatorConfigPath, JSON.stringify(opts.operatorConfig, null, 2));
				process.env.PI_CONFIG_FILES = operatorConfigPath;
			} else {
				delete process.env.PI_CONFIG_FILES;
			}

			const storePath = path.join(dir.path(), "routing.sqlite");
			const overlayPath = path.join(dir.path(), "overlay.json");
			fs.writeFileSync(
				overlayPath,
				JSON.stringify({
					version: 2,
					tasks: [
						{
							id: "reviews",
							tiers: { B: ["acp:antigravity/gemini-helium"], S: ["acp:antigravity/gemini-4-neon"] },
							efforts: {
								"acp:antigravity/gemini-helium": "medium",
								"acp:antigravity/gemini-4-neon": "medium",
							},
						},
					],
				}),
			);

			const { auth, models, registry } = await createReviewAuthAndRegistry(dir.path());

			const settings = await Settings.loadIsolated({
				inMemory: false,
				cwd,
				agentDir,
				overrides: {
					"compaction.enabled": false,
					"todo.enabled": false,
					"retry.enabled": false,
					"task.perCallModel": "on",
					"task.perCallModelAllow": [
						"openai-codex/gpt-6.2-sol",
						"anthropic/claude-sonnet-5-5",
						"cursor/grok-4.7-fast",
					],
				},
			});

			const sessionManager = opts.sessionManagerFactory
				? await opts.sessionManagerFactory(cwd, sessionDir)
				: SessionManager.create(cwd, sessionDir);

			const registerSessionAuthor = (sessionId: string) => {
				const indexPath = path.join(sessionIndexDir, "sessions.json");
				const existing = fs.existsSync(indexPath)
					? (JSON.parse(fs.readFileSync(indexPath, "utf8")) as Array<Record<string, unknown>>)
					: [];
				if (!existing.some(entry => String(entry.ompSessionFile ?? "").includes(sessionId))) {
					existing.push({
						ompSessionFile: `/chat/date_${sessionId}.jsonl`,
						modelId: "openai-codex/gpt-6.2-sol",
						authorRoutes: [],
					});
					fs.writeFileSync(indexPath, JSON.stringify(existing));
				}
			};
			registerSessionAuthor(sessionManager.getSessionId());

			const created = await createAgentSession({
				cwd,
				agentDir,
				settings,
				sessionManager,
				authStorage: auth,
				modelRegistry: registry,
				model: models[0],
				subagentPolicy: createPolicyArgv(overlayPath, storePath),
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				skills: [],
				rules: [],
				contextFiles: [],
			});
			const { session } = created;
			engineCleanups.push(() => session.dispose());

			const managedRoot = managedRootById(session.sessionId);
			if (!managedRoot) throw new Error("Expected ManagedRoot attached to AgentSession");
			session.registerSessionChangeCallback(() => registerSessionAuthor(session.sessionManager.getSessionId()));

			const { hostExec, preparedCalls, runCalls } = createMockHostExec([AGY_HELIUM_OFFER, AGY_FRONTIER_OFFER]);
			managedRoot.hostExec = hostExec;

			const runReviewTask = async (
				agent: "reviewer" | "frontier-reviewer",
				callId: string,
				assignment: string,
				options?: { isolated?: boolean },
			) => {
				const taskTool = session.getToolByName("task");
				if (!taskTool) throw new Error("Expected built-in task tool");
				const res = await taskTool.execute(callId, {
					context: "Inspect the external snapshot.",
					tasks: [
						{
							id: "Rev1",
							agent,
							description: "Snapshot review",
							task: assignment,
							...(options?.isolated ? { isolated: true } : {}),
						},
					],
				});
				await session.asyncJobManager?.waitForAll();
				return res;
			};

			const expectTaskOk = (res: { isError?: boolean; content: ReadonlyArray<{ type: string; text?: string }> }) => {
				if (res.isError) {
					const text = res.content
						.filter(
							(part): part is { type: "text"; text: string } =>
								part.type === "text" && typeof part.text === "string",
						)
						.map(part => part.text)
						.join("\n");
					throw new Error(`Expected task success, got error: ${text}`);
				}
			};

			return {
				dir,
				cwd,
				sessionDir,
				storePath,
				session,
				sessionManager,
				preparedCalls,
				runCalls,
				runReviewTask,
				expectTaskOk,
			};
		}

		it("preserves operator PI_CONFIG_FILES roots across RPC switch_session onto transcripts without additionalDirectories, preserves target header roots, and does not carry previous session roots", async () => {
			const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-snap-"));
			const prevOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-prev-"));
			const targetHeaderDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-target-"));
			engineCleanups.push(() => fs.rmSync(snapDir, { recursive: true, force: true }));
			engineCleanups.push(() => fs.rmSync(prevOnlyDir, { recursive: true, force: true }));
			engineCleanups.push(() => fs.rmSync(targetHeaderDir, { recursive: true, force: true }));
			fs.writeFileSync(path.join(snapDir, "snapshot.ts"), "export const v = 1;\n");
			const canonicalSnap = fs.realpathSync(snapDir);

			const f = await createProductionReviewSession({
				operatorConfig: { workspace: { additionalDirectories: [snapDir] } },
			});

			// Startup has operator snapDir; add an ad-hoc root to the outgoing session that must NOT carry over.
			expect(f.sessionManager.getAdditionalDirectories()).toEqual([path.resolve(snapDir)]);
			await f.sessionManager.addWorkspaceDirectory(prevOnlyDir);
			expect(f.sessionManager.getAdditionalDirectories()).toEqual([
				path.resolve(snapDir),
				path.resolve(prevOnlyDir),
			]);

			// Target 1: durable transcript originally created WITHOUT additionalDirectories.
			const targetWithoutDirs = await createDurableTranscript(f.cwd, f.sessionDir);
			expect(readTranscriptHeader(targetWithoutDirs).additionalDirectories).toBeUndefined();

			const switched1 = await handleRpcSessionChange(f.session, {
				type: "switch_session",
				sessionPath: targetWithoutDirs,
			});
			expect(switched1.type).toBe("switch_session");
			expect(switched1.data.cancelled).toBe(false);
			expect(f.sessionManager.getAdditionalDirectories()).toEqual([path.resolve(snapDir)]);
			expect(readTranscriptHeader(targetWithoutDirs).additionalDirectories).toEqual([path.resolve(snapDir)]);

			// Both reviewer and frontier-reviewer receive canonicalSnap through the real ToolSession -> prepare -> run path.
			const revResult = await f.runReviewTask("reviewer", "call-rev-1", "Review snapshot.");
			f.expectTaskOk(revResult);
			expect(expectLast(f.preparedCalls).reviewPaths).toEqual([canonicalSnap]);
			expect(expectLast(f.runCalls).reviewPaths).toEqual([canonicalSnap]);

			const frontierResult = await f.runReviewTask("frontier-reviewer", "call-frontier-1", "Frontier review.");
			f.expectTaskOk(frontierResult);
			expect(expectLast(f.preparedCalls).reviewPaths).toEqual([canonicalSnap]);
			expect(expectLast(f.runCalls).reviewPaths).toEqual([canonicalSnap]);

			// Target 2: durable transcript with its own target-specific header root (not in operator config).
			const targetWithOwnRoot = await createDurableTranscript(f.cwd, f.sessionDir, {
				additionalDirectories: [targetHeaderDir],
			});
			const switched2 = await handleRpcSessionChange(f.session, {
				type: "switch_session",
				sessionPath: targetWithOwnRoot,
			});
			expect(switched2.data.cancelled).toBe(false);
			expect(f.sessionManager.getAdditionalDirectories()).toEqual([
				path.resolve(targetHeaderDir),
				path.resolve(snapDir),
			]);
			expect(readTranscriptHeader(targetWithOwnRoot).additionalDirectories).toEqual([
				path.resolve(targetHeaderDir),
				path.resolve(snapDir),
			]);

			// Only the operator-authorized snapDir qualifies for AGY reviewPaths; targetHeaderDir is preserved in session
			// but NOT escalated to reviewPaths.
			const rev2Result = await f.runReviewTask("reviewer", "call-rev-2", "Review with target header root.");
			f.expectTaskOk(rev2Result);
			expect(expectLast(f.preparedCalls).reviewPaths).toEqual([canonicalSnap]);
			expect(expectLast(f.runCalls).reviewPaths).toEqual([canonicalSnap]);
		}, 20_000);

		it("handles cold reload, same-session reload, and same-dir as cwd consistently", async () => {
			const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-cold-"));
			engineCleanups.push(() => fs.rmSync(snapDir, { recursive: true, force: true }));
			const canonicalSnap = fs.realpathSync(snapDir);

			// 1. Cold reload: SessionManager.open on a transcript originally without additionalDirectories.
			let coldTranscript = "";
			const cold = await createProductionReviewSession({
				operatorConfig: { workspace: { additionalDirectories: [snapDir] } },
				sessionManagerFactory: async (cwd, sessionDir) => {
					coldTranscript = await createDurableTranscript(cwd, sessionDir);
					return await SessionManager.open(coldTranscript, sessionDir);
				},
			});
			expect(cold.sessionManager.getAdditionalDirectories()).toEqual([path.resolve(snapDir)]);
			const coldRev = await cold.runReviewTask("reviewer", "call-cold-1", "Cold reload review.");
			cold.expectTaskOk(coldRev);
			expect(expectLast(cold.preparedCalls).reviewPaths).toEqual([canonicalSnap]);
			expect(expectLast(cold.runCalls).reviewPaths).toEqual([canonicalSnap]);

			// 2. Same-session reload: strip additionalDirectories from disk header, then switchSession to same path.
			const lines = fs.readFileSync(coldTranscript, "utf8").split("\n").filter(Boolean);
			const stripped = lines.map(line => {
				const entry = JSON.parse(line) as Record<string, unknown>;
				if (entry.type === "session") delete entry.additionalDirectories;
				return JSON.stringify(entry);
			});
			fs.writeFileSync(coldTranscript, `${stripped.join("\n")}\n`);
			expect(readTranscriptHeader(coldTranscript).additionalDirectories).toBeUndefined();

			expect(await cold.session.switchSession(coldTranscript)).toBe(true);
			expect(cold.sessionManager.getAdditionalDirectories()).toEqual([path.resolve(snapDir)]);
			const reloadRev = await cold.runReviewTask("reviewer", "call-reload-1", "Same-session reload review.");
			cold.expectTaskOk(reloadRev);
			expect(expectLast(cold.preparedCalls).reviewPaths).toEqual([canonicalSnap]);
			expect(expectLast(cold.runCalls).reviewPaths).toEqual([canonicalSnap]);

			// 3. Inverse control: reload the same-cwd saved header WITHOUT operator setting -> header alone must not
			// authorize reviewPaths at prepare OR run (grantAuthority intersection).
			expect(readTranscriptHeader(coldTranscript).additionalDirectories).toEqual([path.resolve(snapDir)]);
			await cold.session.dispose();
			const headerOnly = await createProductionReviewSession({
				cwd: cold.cwd,
				sessionDir: cold.sessionDir,
				sessionManagerFactory: async () => await SessionManager.open(coldTranscript, cold.sessionDir),
			});
			expect(headerOnly.sessionManager.getAdditionalDirectories()).toEqual([path.resolve(snapDir)]);
			const headerOnlyRev = await headerOnly.runReviewTask(
				"reviewer",
				"call-header-only-1",
				"Header-only reload without operator grant.",
			);
			headerOnly.expectTaskOk(headerOnlyRev);
			expect(expectLast(headerOnly.preparedCalls).reviewPaths).toBeUndefined();
			expect(expectLast(headerOnly.runCalls).reviewPaths).toBeUndefined();

			// 4. Same dir as cwd: operator config points at cwd itself -> excluded from additionalDirectories and reviewPaths.
			const sameDirFixture = await createProductionReviewSession({
				operatorConfig: { workspace: { additionalDirectories: ["."] } },
			});
			const sameDirTarget = await createDurableTranscript(sameDirFixture.cwd, sameDirFixture.sessionDir);
			expect(await sameDirFixture.session.switchSession(sameDirTarget)).toBe(true);
			expect(sameDirFixture.sessionManager.getAdditionalDirectories()).toEqual([]);
			const sameDirRev = await sameDirFixture.runReviewTask("reviewer", "call-samedir-1", "Same dir review.");
			sameDirFixture.expectTaskOk(sameDirRev);
			expect(expectLast(sameDirFixture.preparedCalls).reviewPaths).toBeUndefined();
			expect(expectLast(sameDirFixture.runCalls).reviewPaths).toBeUndefined();
		}, 20_000);

		it("rejects project-only grants, isolation, and unreadable snapshots before spend after switchSession, and rolls back cleanly on rejected switches", async () => {
			const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-reject-"));
			const prevOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-rollback-prev-"));
			engineCleanups.push(() => fs.rmSync(snapDir, { recursive: true, force: true }));
			engineCleanups.push(() => fs.rmSync(prevOnlyDir, { recursive: true, force: true }));

			// 1. Project-only workspace.additionalDirectories (no operator PI_CONFIG_FILES grant) + prompt mention -> omitted.
			const projectOnly = await createProductionReviewSession({
				projectSettings: { workspace: { additionalDirectories: [snapDir] } },
			});
			const projectTarget = await createDurableTranscript(projectOnly.cwd, projectOnly.sessionDir);
			expect(await projectOnly.session.switchSession(projectTarget)).toBe(true);
			const projRes = await projectOnly.runReviewTask(
				"reviewer",
				"call-proj-1",
				`Please inspect ${snapDir}/snapshot.ts`,
			);
			projectOnly.expectTaskOk(projRes);
			expect(expectLast(projectOnly.preparedCalls).reviewPaths).toBeUndefined();
			expect(expectLast(projectOnly.runCalls).reviewPaths).toBeUndefined();

			// 2. Isolation requested -> reviewPaths omitted even with operator PI_CONFIG_FILES grant.
			const isolated = await createProductionReviewSession({
				operatorConfig: {
					workspace: { additionalDirectories: [snapDir] },
					task: { isolation: { enabled: true } },
				},
			});
			const isoTarget = await createDurableTranscript(isolated.cwd, isolated.sessionDir);
			expect(await isolated.session.switchSession(isoTarget)).toBe(true);
			expect(isolated.sessionManager.getAdditionalDirectories()).toEqual([path.resolve(snapDir)]);
			await isolated.runReviewTask("reviewer", "call-iso-1", "Isolated review.", { isolated: true });
			expect(expectLast(isolated.preparedCalls).reviewPaths).toBeUndefined();

			// 3. Unreadable snapshot after switchSession -> fails before spend with zero cooldowns.
			const unreadableDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-unreadable-"));
			engineCleanups.push(() => {
				try {
					fs.chmodSync(unreadableDir, 0o755);
				} catch {}
				fs.rmSync(unreadableDir, { recursive: true, force: true });
			});
			const unreadable = await createProductionReviewSession({
				operatorConfig: { workspace: { additionalDirectories: [unreadableDir] } },
			});
			const unreadTarget = await createDurableTranscript(unreadable.cwd, unreadable.sessionDir);
			expect(await unreadable.session.switchSession(unreadTarget)).toBe(true);
			fs.chmodSync(unreadableDir, 0o000);
			const unreadRes = await unreadable.runReviewTask("reviewer", "call-unread-1", "Unreadable snapshot review.");
			expect(unreadRes.isError).toBe(true);
			const unreadText = unreadRes.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map(part => part.text)
				.join("\n");
			expect(unreadText).toMatch(/unreadable before dispatch/i);
			expect(unreadable.preparedCalls).toHaveLength(0);
			expect(unreadable.runCalls).toHaveLength(0);
			const db = new Database(unreadable.storePath, { readonly: true });
			try {
				expect(db.query("SELECT * FROM review_cooldowns").all()).toEqual([]);
			} finally {
				db.close();
			}

			// 4. Rejected switch (cross-project onCwdChange returns false) rolls back with no stale grants and untouched target.
			const rollback = await createProductionReviewSession({
				operatorConfig: { workspace: { additionalDirectories: [snapDir] } },
			});
			await rollback.sessionManager.addWorkspaceDirectory(prevOnlyDir);
			const otherCwd = path.join(rollback.dir.path(), "other-project");
			fs.mkdirSync(otherCwd, { recursive: true });
			const otherTarget = await createDurableTranscript(otherCwd, rollback.sessionDir);
			expect(readTranscriptHeader(otherTarget).additionalDirectories).toBeUndefined();

			const accepted = await rollback.session.switchSession(otherTarget, {
				onCwdChange: async () => false,
			});
			expect(accepted).toBe(false);
			expect(rollback.sessionManager.getAdditionalDirectories()).toEqual([
				path.resolve(snapDir),
				path.resolve(prevOnlyDir),
			]);
			// Target file on disk must remain untouched when the switch was rejected.
			expect(readTranscriptHeader(otherTarget).additionalDirectories).toBeUndefined();

			// 5. Failed switch (unrestorable saved model on same-cwd target with its own header root) throws, rolls back,
			// leaves target untouched on disk, and leaks zero target roots into the outgoing session.
			const targetOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-prod-rollback-target-"));
			engineCleanups.push(() => fs.rmSync(targetOnlyDir, { recursive: true, force: true }));
			const failingManager = SessionManager.create(rollback.cwd, rollback.sessionDir);
			await failingManager.setAdditionalDirectories([targetOnlyDir]);
			failingManager.appendModelChange("nonexistent-provider/no-such-model");
			failingManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "Unrestorable model turn." }],
				api: "openai-codex-responses",
				provider: "nonexistent-provider",
				model: "no-such-model",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await failingManager.flush();
			const failingTarget = failingManager.getSessionFile()!;
			await expect(rollback.session.switchSession(failingTarget)).rejects.toThrow(/Could not restore model/i);
			expect(rollback.sessionManager.getAdditionalDirectories()).toEqual([
				path.resolve(snapDir),
				path.resolve(prevOnlyDir),
			]);
			expect(readTranscriptHeader(failingTarget).additionalDirectories).toEqual([path.resolve(targetOnlyDir)]);
		}, 20_000);
	},
);
