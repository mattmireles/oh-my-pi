import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { type } from "@oh-my-pi/omptype";
import {
	FIREWORKS_ULTRAFAST_BASE_MODEL,
	FIREWORKS_ULTRAFAST_MODEL_ID,
	FIREWORKS_ULTRAFAST_ROUTER,
	fireworksUltraFastModel,
	isFireworksUltraFastRoute,
} from "@oh-my-pi/pi-catalog/fireworks-ultrafast";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	resolveCliModel,
	resolveExactModelIdentity,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
	resolveModelScope,
	resolveSessionModelSelector,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { serveRpcSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { type CreateAgentSessionOptions, type CustomTool, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

const KEY = "fw_SECRET";
const SELECTOR = `fireworks/${FIREWORKS_ULTRAFAST_MODEL_ID}`;

interface Frame {
	type?: string;
	id?: string;
	status?: string;
	success?: boolean;
	error?: unknown;
	data?: Record<string, unknown>;
	message?: { role?: string; stopReason?: string; errorMessage?: string };
}

interface Sent {
	url: string;
	authorization: string | null;
	body: {
		model?: string;
		messages?: Array<Record<string, unknown>>;
		tools?: Array<{ function?: { name?: string } }>;
		reasoning_effort?: string;
	};
}

class Host {
	readonly frames: Frame[] = [];
	readonly session: AgentSession;
	readonly #ended: Promise<number>;
	readonly #input = Promise.withResolvers<void>();
	readonly #open = Promise.withResolvers<(frame: unknown) => void>();
	readonly #waiting = new Set<() => void>();
	#next = 0;

	constructor(session: AgentSession) {
		this.session = session;
		this.#ended = serveRpcSession(session, {
			transport: {
				reserveBytes: 0,
				output: {
					write: lines => {
						for (const line of lines) {
							this.frames.push(JSON.parse(line) as Frame);
						}
						for (const check of this.#waiting) check();
					},
				},
				frames: onFrame => {
					this.#open.resolve(onFrame);
					return this.#input.promise;
				},
			},
		});
	}

	async waitFor(matches: (frame: Frame) => boolean): Promise<Frame> {
		const found = this.frames.find(matches);
		if (found) return found;
		const { promise, resolve } = Promise.withResolvers<Frame>();
		const check = (): void => {
			const frame = this.frames.find(matches);
			if (!frame) return;
			this.#waiting.delete(check);
			resolve(frame);
		};
		this.#waiting.add(check);
		return promise;
	}

	async write(...frames: object[]): Promise<void> {
		const send = await this.#open.promise;
		for (const frame of frames) send(frame);
	}

	async command(command: { type: string; [field: string]: unknown }): Promise<Frame> {
		const id = `c${++this.#next}`;
		await this.write({ id, ...command });
		return this.waitFor(frame => frame.type === "response" && frame.id === id);
	}

	async prompt(message: string): Promise<Frame> {
		const response = await this.command({ type: "prompt", message });
		if (response.success !== true || response.data?.agentInvoked === false) return response;
		await this.waitFor(frame => frame.type === "prompt_result" && frame.id === response.id);
		return response;
	}

	async selectFireworks(thinkingLevel?: string): Promise<Frame> {
		return this.command({
			type: "set_model",
			provider: "fireworks",
			modelId: FIREWORKS_ULTRAFAST_MODEL_ID,
			...(thinkingLevel !== undefined && { thinkingLevel }),
		});
	}

	async state(): Promise<Record<string, unknown>> {
		return (await this.command({ type: "get_state" })).data ?? {};
	}

	async stop(): Promise<void> {
		this.#input.resolve();
		await this.#ended;
	}
}

function sse(...events: Array<object | string>): Response {
	const text = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function chunk(delta: object, finish: string | null = null): object {
	return {
		id: "resp-1",
		object: "chat.completion.chunk",
		created: 0,
		model: FIREWORKS_ULTRAFAST_BASE_MODEL,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

const says = (text: string) => (): Response => sse(chunk({ content: text }), chunk({}, "stop"), "[DONE]");

const callsLookup = (): Response =>
	sse(
		chunk({ reasoning_content: "I should look it up." }),
		chunk({
			tool_calls: [
				{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"word\":\"borg\"}" } },
			],
		}),
		chunk({}, "tool_calls"),
		"[DONE]",
	);

let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
let credentialId: number;
let sent: Sent[];
let replies: Array<() => Response | Promise<Response>>;
let hosts: Host[];
let lookups: string[];
let duringLookup: () => Promise<void>;
let savedLock: string | undefined;

async function otherEngine(change: (store: AuthStorage) => Promise<unknown>): Promise<void> {
	const store = await AuthStorage.create(dir.join("agent.db"));
	try {
		await store.credentials.reload();
		await change(store);
	} finally {
		store.close();
	}
}

function login(store: AuthStorage, key: string): Promise<unknown> {
	return store.oauth.login("fireworks", {
		onAuth: () => {},
		onPrompt: async () => key,
		fetch: async () => Response.json({ models: [] }),
	});
}

interface FileEntry {
	type?: string;
	customType?: string;
	data?: Record<string, unknown>;
}

async function records(file: string | undefined): Promise<Record<string, unknown>[]> {
	if (!file) throw new Error("the session has no file");
	const lines = (await Bun.file(file).text()).split("\n").filter(Boolean);
	return lines
		.map(line => JSON.parse(line) as FileEntry)
		.flatMap(entry =>
			entry.type === "custom" && entry.customType === "fireworks_ultrafast" && entry.data ? [entry.data] : [],
		);
}

const lookupTool: CustomTool = {
	name: "lookup",
	label: "Lookup",
	description: "Looks a word up.",
	loadMode: "essential",
	parameters: type({ word: "string" }),
	async execute(_id, params) {
		lookups.push(String((params as { word?: unknown }).word));
		await duringLookup();
		return { content: [{ type: "text", text: "a cube" }] };
	},
};

async function open(options: Partial<CreateAgentSessionOptions> = {}, settingOverrides: Record<string, unknown> = {}): Promise<Host> {
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
		authStorage: auth,
		modelRegistry: registry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"goal.continuationModes": ["rpc"],
			...settingOverrides,
		}),
		model: getBundledModel("anthropic", "claude-sonnet-4-5"),
		customTools: [lookupTool],
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		...options,
	});
	const host = new Host(session);
	hosts.push(host);
	return host;
}

beforeEach(async () => {
	savedLock = process.env.OMP_NO_AMBIENT_KEYS;
	process.env.OMP_NO_AMBIENT_KEYS = "1";
	dir = await TempDir.create("rpc-fireworks-ultrafast-");
	auth = await AuthStorage.create(dir.join("agent.db"));
	await auth.credentials.reload();
	auth.keys.setRuntime("anthropic", "test-key");
	await login(auth, KEY);
	const id = auth.credentials.list("fireworks")[0]?.id;
	if (id === undefined) throw new Error("the login stored no key");
	credentialId = id;
	registry = new ModelRegistry(auth, dir.join("models.yml"));
	sent = [];
	replies = [];
	hosts = [];
	lookups = [];
	duringLookup = async () => {};
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const inference = /\/(chat\/completions|messages|responses)(\?|$)/.test(url);
			if (!inference) return new Response("not here", { status: 404 });
			sent.push({
				url,
				authorization: new Headers(init?.headers).get("authorization"),
				body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
			});
			const reply = replies.shift();
			return reply ? reply() : new Response("unscripted", { status: 500 });
		}),
	);
});

afterEach(async () => {
	await Promise.all(hosts.map(host => host.stop()));
	vi.restoreAllMocks();
	auth.close();
	await dir.remove();
	if (savedLock === undefined) delete process.env.OMP_NO_AMBIENT_KEYS;
	else process.env.OMP_NO_AMBIENT_KEYS = savedLock;
});

describe("simplified Fireworks Ultra-fast RPC route", () => {
	it("advertises fireworksUltraFast only under ambient-key lock and lists the model with pricing when keyed", async () => {
		const host = await open();
		expect(await host.state()).toMatchObject({ fireworksUltraFast: 1, ambientKeysBlocked: true });
		const listed = await host.command({ type: "get_available_models", waitForDiscovery: false });
		const { models } = listed.data as {
			models: Array<{ provider: string; id: string; baseUrl: string; cost: { input: number; output: number } }>;
		};
		expect(models.filter(row => row.provider === "fireworks" && row.id === FIREWORKS_ULTRAFAST_MODEL_ID)).toEqual([
			expect.objectContaining({
				baseUrl: "https://api.fireworks.ai/inference/v1",
				cost: expect.objectContaining({ input: 0.375, output: 1.5 }),
			}),
		]);
		expect(registry.getAvailable().some(isFireworksUltraFastRoute)).toBe(false);
		expect(registry.hasConfiguredAuth(fireworksUltraFastModel())).toBe(true);
		expect(isFireworksUltraFastRoute(resolveModelOverride([SELECTOR], registry).model)).toBe(true);
		expect(resolveModelOverride([`${SELECTOR}:max`], registry)).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
			thinkingLevel: "max",
		});
		expect(resolveExactModelIdentity(SELECTOR, registry)).toMatchObject({
			provider: "fireworks",
			id: FIREWORKS_ULTRAFAST_MODEL_ID,
		});
		expect(
			resolveCliModel({ cliModel: SELECTOR, modelRegistry: registry, settings: host.session.settings }).model,
		).toMatchObject({ provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID });
		expect(
			(await resolveModelScope([SELECTOR], registry, undefined, host.session.settings)).map(
				entry => entry.model.id,
			),
		).toEqual([FIREWORKS_ULTRAFAST_MODEL_ID]);

		await auth.credentials.remove("fireworks");
		const unkeyed = await host.command({ type: "get_available_models", waitForDiscovery: false });
		const after = (unkeyed.data as { models: Array<{ provider: string; id: string }> }).models;
		expect(after.some(row => row.provider === "fireworks" && row.id === FIREWORKS_ULTRAFAST_MODEL_ID)).toBe(false);
		const refused = await host.selectFireworks();
		expect(refused.success).toBe(false);
	});

	it("is absent and refused without OMP_NO_AMBIENT_KEYS=1", async () => {
		delete process.env.OMP_NO_AMBIENT_KEYS;
		const host = await open();
		const state = await host.state();
		expect(state.fireworksUltraFast).toBeUndefined();
		const refused = await host.selectFireworks();
		expect(refused.success).toBe(false);
		expect(sent).toHaveLength(0);
	});

	it("resolves an explicit Fireworks task model without falling back to the parent model", async () => {
		const host = await open();
		const resolved = await resolveModelOverrideWithAuthFallback(
			[SELECTOR],
			"anthropic/claude-sonnet-4-5",
			host.session.modelRegistry,
			host.session.settings,
			"s1",
			{ exactOnly: true },
		);
		expect(isFireworksUltraFastRoute(resolved.model)).toBe(true);
		expect(resolved.authFallbackUsed).toBe(false);
	});

	it("uses ordinary set_model with zero send-on-select, replays reasoning_content, journals credentialId, and allows follow_up after success", async () => {
		const host = await open();
		const selected = await host.selectFireworks("high");
		expect(selected).toMatchObject({ success: true });
		expect(sent).toHaveLength(0);

		const badEffort = await host.selectFireworks("low");
		expect(badEffort.success).toBe(true);
		expect(sent).toHaveLength(0);
		const withRole = await host.command({
			type: "set_model",
			provider: "fireworks",
			modelId: FIREWORKS_ULTRAFAST_MODEL_ID,
			role: "smol",
		});
		expect(withRole.success).toBe(false);

		replies.push(callsLookup, says("A borg is a cube."), says("Follow-up answered."));
		duringLookup = async () => {
			const queued = await host.command({ type: "follow_up", message: "follow up note" });
			expect(queued.success).toBe(true);
		};
		await host.prompt("what is a borg?");
		await host.session.waitForIdle();

		expect(lookups).toEqual(["borg"]);
		expect(sent.length).toBe(3);
		expect(sent.every(r => r.body.model === FIREWORKS_ULTRAFAST_ROUTER && r.authorization === `Bearer ${KEY}`)).toBe(true);
		const continuationMessages = sent[1]?.body.messages ?? [];
		expect(continuationMessages.some(m => m.role === "assistant" && m.reasoning_content === "I should look it up.")).toBe(true);

		const file = (await host.state()).sessionFile as string | undefined;
		const journal = await records(file);
		expect(journal.filter(r => r.event === "sent" && r.credentialId === credentialId)).toHaveLength(3);
		expect(journal.filter(r => r.event === "ended" && r.outcome === "completed")).toHaveLength(3);
		expect(journal.some(r => r.event === "turn")).toBe(true);
	});

	it.each([
		["HTTP 503", (): Response => new Response("unavailable", { status: 503 })],
		["connection reset", (): Response => { throw new TypeError("ECONNRESET"); }],
	])("Falsifier A (%s): post-tool failure with retry + fallbackChains + queued follow_up makes 1 attempt and stops", async (_label, failStep2) => {
		const host = await open({}, {
			"retry.enabled": true,
			"retry.maxRetries": 2,
			"retry.fallbackChains": { [SELECTOR]: ["anthropic/claude-sonnet-4-5"] },
		});
		expect(await host.selectFireworks()).toMatchObject({ success: true });
		replies.push(callsLookup, failStep2, says("must never be reached"));
		duringLookup = async () => {
			await host.command({ type: "follow_up", message: "must not run after failure" });
		};
		await host.prompt("run tool then fail");
		await host.session.waitForIdle();

		expect(lookups).toEqual(["borg"]);
		expect(sent).toHaveLength(2);
		expect(sent[0]?.body.model).toBe(FIREWORKS_ULTRAFAST_ROUTER);
		expect(sent[1]?.body.model).toBe(FIREWORKS_ULTRAFAST_ROUTER);
		expect(sent.every(r => r.url.startsWith("https://api.fireworks.ai/"))).toBe(true);

		const file = (await host.state()).sessionFile as string | undefined;
		const journal = await records(file);
		expect(journal.filter(r => r.event === "sent" && r.credentialId === credentialId)).toHaveLength(2);
		expect(journal.filter(r => r.event === "ended" && r.outcome === "completed")).toHaveLength(1);
		expect(journal.filter(r => r.event === "ended" && r.outcome === "failed")).toHaveLength(1);
		const terminalError = host.frames.find(f => f.type === "message_end" && f.message?.role === "assistant" && f.message?.stopReason === "error");
		expect(terminalError?.message?.errorMessage).toBeTruthy();
	});

	it("fails closed before HTTP send when the sent journal write throws", async () => {
		const host = await open();
		expect(await host.selectFireworks()).toMatchObject({ success: true });
		const orig = host.session.sessionManager.appendCustomEntry.bind(host.session.sessionManager);
		const journalSpy = vi.spyOn(host.session.sessionManager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === "fireworks_ultrafast") throw new Error("disk full");
			return orig(type, data);
		});
		replies.push(says("must never send"));
		await host.prompt("blocked by journal");
		await host.session.waitForIdle();
		expect(sent).toHaveLength(0);

		// A subsequent successful request must start at step 1 (the failed journal write did not burn a step).
		journalSpy.mockRestore();
		replies.push(says("ok after recovery"));
		await host.prompt("succeeds");
		await host.session.waitForIdle();
		expect(sent).toHaveLength(1);
		const file = (await host.state()).sessionFile as string | undefined;
		const journal = await records(file);
		expect(journal.filter(r => r.event === "sent").map(r => r.step)).toEqual([1]);
	});

	it("preserves supported thinking suffixes on restore and uses the normal effort aliases", async () => {
		const host = await open();
		const registry = host.session.modelRegistry;
		expect(resolveSessionModelSelector(registry, SELECTOR)).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
		});
		expect(resolveSessionModelSelector(registry, `${SELECTOR}:low`)).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
			thinkingLevel: "low",
		});
		expect(resolveSessionModelSelector(registry, `${SELECTOR}:high`)).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
			thinkingLevel: "high",
		});
		expect(resolveSessionModelSelector(registry, `${SELECTOR}:max`)).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
			thinkingLevel: "max",
		});
		expect(resolveSessionModelSelector(registry, `${SELECTOR}:inherit`)).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
			thinkingLevel: "inherit",
		});
		const unsupported = resolveSessionModelSelector(registry, `${SELECTOR}:persistent`);
		expect(unsupported).toMatchObject({
			model: { provider: "fireworks", id: FIREWORKS_ULTRAFAST_MODEL_ID },
		});
		expect(unsupported?.thinkingLevel).toBeUndefined();
	});

	it("ignores disabled Fireworks rows alongside one active login key", async () => {
		const host = await open();
		const origList = host.session.modelRegistry.authStorage.credentials.list.bind(
			host.session.modelRegistry.authStorage.credentials,
		);
		vi.spyOn(host.session.modelRegistry.authStorage.credentials, "list").mockImplementation(provider => {
			const rows = origList(provider);
			if (provider !== "fireworks") return rows;
			return [
				...rows,
				{
					id: 999,
					provider: "fireworks",
					credential: { type: "api_key", source: "login", key: "fw_OLD" },
					disabledCause: "deleted by user",
				},
			];
		});
		expect(await host.selectFireworks()).toMatchObject({ success: true });
		replies.push(says("active row wins"));
		await host.prompt("hello");
		await host.session.waitForIdle();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.authorization).toBe(`Bearer ${KEY}`);
	});

	it("compacts on the selected Fireworks route with one journaled request while unpermitted helpers get no key", async () => {
		const host = await open({}, { "compaction.keepRecentTokens": 10 });
		expect(await host.selectFireworks()).toMatchObject({ success: true });
		// Unpermitted helper callers still get no Fireworks key through modelRegistry.
		expect(await host.session.modelRegistry.getApiKey(host.session.model!, host.session.sessionId)).toBeUndefined();

		const longChunk = "alpha beta gamma delta epsilon ".repeat(40);
		replies.push(
			says(longChunk),
			says(longChunk),
			says("Summary of conversation"),
			says("Prefix summary"),
			says("Short summary"),
		);
		await host.prompt(`first ${longChunk}`);
		await host.session.waitForIdle();
		await host.prompt(`second ${longChunk}`);
		await host.session.waitForIdle();
		const before = sent.length;
		expect(before).toBe(2);

		await host.session.compact("summarize");
		const compactionRequests = sent.slice(before);
		expect(compactionRequests.length).toBeGreaterThanOrEqual(1);
		expect(compactionRequests.every(r => r.body.model === FIREWORKS_ULTRAFAST_ROUTER)).toBe(true);
		const file = (await host.state()).sessionFile as string | undefined;
		const journal = await records(file);
		expect(journal.filter(r => r.event === "sent")).toHaveLength(sent.length);
		expect(journal.filter(r => r.event === "ended" && r.outcome === "completed")).toHaveLength(sent.length);
		expect(journal.filter(r => r.event === "turn")).toHaveLength(3);
	});

	it.each(["disconnect", "switch-model"] as const)(
		"Falsifier B (%s): held before_agent_start hook sends 0 HTTP requests",
		async action => {
			const entered = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const host = await open({
				extensions: [
					pi =>
						pi.on("before_agent_start", async () => {
							entered.resolve();
							await released.promise;
						}),
				],
			});
			expect(await host.selectFireworks()).toMatchObject({ success: true });
			const response = await host.command({ type: "prompt", message: "held prompt" });
			expect(response.success).toBe(true);
			await entered.promise;

			if (action === "disconnect") {
				await otherEngine(store => store.credentials.remove("fireworks"));
			} else {
				expect(
					await host.command({ type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" }),
				).toMatchObject({ success: true });
			}
			replies.push(says("must never send"));
			released.resolve();
			await host.waitFor(frame => frame.type === "prompt_result" && frame.id === response.id);
			await host.session.waitForIdle();
			expect(sent).toHaveLength(0);
		},
	);

	it("allows a subagent session explicitly assigned the pinned route and journals its requests", async () => {
		const child = await open({ taskDepth: 1 });
		expect(child.session.agentKind).toBe("sub");
		await child.session.selectFireworksUltraFast(ThinkingLevel.Low);
		replies.push(says("subagent reply"));
		await child.prompt("subagent attempt");
		await child.session.waitForIdle();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.body.reasoning_effort).toBe("low");
		expect(sent[0]?.body.model).toBe(FIREWORKS_ULTRAFAST_ROUTER);
	});

	it("hides the pinned route from get_available_models when two active rows exist or the provider is disabled", async () => {
		const host = await open();
		const origList = host.session.modelRegistry.authStorage.credentials.list.bind(
			host.session.modelRegistry.authStorage.credentials,
		);
		const listSpy = vi.spyOn(host.session.modelRegistry.authStorage.credentials, "list").mockImplementation(provider => {
			const rows = origList(provider);
			if (provider !== "fireworks") return rows;
			return [
				...rows,
				{
					id: 999,
					provider: "fireworks",
					credential: { type: "api_key", source: "login", key: "fw_SECOND" },
					disabledCause: null,
				},
			];
		});
		const twoRows = await host.command({ type: "get_available_models", waitForDiscovery: false });
		expect(((twoRows.data?.models as Array<{ id: string }>) ?? []).some(m => m.id === FIREWORKS_ULTRAFAST_MODEL_ID)).toBe(false);
		listSpy.mockRestore();

		const disabledHost = await open({}, { disabledProviders: ["fireworks"] });
		const disabled = await disabledHost.command({ type: "get_available_models", waitForDiscovery: false });
		expect(((disabled.data?.models as Array<{ id: string }>) ?? []).some(m => m.id === FIREWORKS_ULTRAFAST_MODEL_ID)).toBe(false);
	});

	it("refuses direct unpermitted helper calls (e.g. auto-title) with 0 HTTP requests", async () => {
		const { completeSimple } = await import("@oh-my-pi/pi-ai");
		const result = await completeSimple(fireworksUltraFastModel(), {
			messages: [{ role: "user", content: "Generate a short title", timestamp: Date.now() }],
		});
		expect(result.stopReason).toBe("error");
		expect(sent).toHaveLength(0);
	});
});
