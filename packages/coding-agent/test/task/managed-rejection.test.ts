/** Plan 083. Real provider transports, credential storage, executor and staged CLI. No external endpoints. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as http2 from "node:http2";
import * as path from "node:path";
import type { AssistantMessage, Model, OAuthCredential } from "@oh-my-pi/pi-ai";
import { markProviderRejection, providerRejection } from "@oh-my-pi/pi-ai/error";
import * as oauth from "@oh-my-pi/pi-ai/registry/oauth";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	AgentServerMessageSchema,
	CursorError,
	CustomErrorDetailsSchema,
	ErrorDetailsSchema,
	InteractionUpdateSchema,
	TextDeltaUpdateSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskPerCallModelAllow } from "@oh-my-pi/pi-coding-agent/task/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { jobResults } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { ManagedSessionGate } from "@oh-my-pi/pi-coding-agent/task/managed/authorization";
import { buildAgentOffers } from "@oh-my-pi/pi-coding-agent/task/managed/offers";
import {
	prepareManagedSubagents,
	reauthorizeManagedSubagent,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { runSubagentFollowUpTurn } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { createEndPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/end-plan-phase";
import {
	finishManagedSpawn,
	replaceRejectedSpawn,
	runAuthorizedFollowUp,
} from "@oh-my-pi/pi-coding-agent/task/managed/dispatch";
import * as policy from "@oh-my-pi/pi-coding-agent/task/managed/policy";
import { parseSubagentPolicy, routingProtocol } from "@oh-my-pi/pi-coding-agent/task/managed/policy-argv";
import { git, initRepo } from "../helpers/tcodingagen38";
import { isTaskToolDetails, type TaskParams, type TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskSession, testAgent } from "../helpers/Ucodingagen10";
import { useSessionHarness } from "../helpers/agent-session-9";
import { authorization, memoryStore } from "./managed-phase-fixture";

const checkout = process.env.BORG_POLICY_CHECKOUT;
const haiku = "claude-haiku-5-5";
const sol = "gpt-6.2-sol";
const cursorModel = "grok-4.7-fast";
const delay = 84_777_000;
const denied = { type: "error", error: { type: "rate_limit_error", message: "Rate limit for this model" } };
const modelUnavailable = { type: "error", error: { code: "model_unavailable", message: "Model unavailable" } };
const quotaExceeded = { type: "error", error: { code: "quota_exceeded", message: "Quota exceeded" } };
const refusal = () => Response.json(denied, { status: 429, headers: { "retry-after-ms": String(delay) } });
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const ref of AgentRegistry.global().list()) {
		await ref.session?.dispose?.();
		AgentRegistry.global().unregister(ref.id);
	}
	for (const done of cleanups.splice(0).reverse()) await done();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

const events = (frames: { type: string; [key: string]: unknown }[]) =>
	new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

function cursorConnectFrame(payload: Uint8Array, flags = 0): Buffer {
	const frame = Buffer.alloc(5 + payload.length);
	frame[0] = flags;
	frame.writeUInt32BE(payload.length, 1);
	frame.set(payload, 5);
	return frame;
}

function cursorTextFrame(text: string): Buffer {
	const message = create(AgentServerMessageSchema, {
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
			}),
		},
	});
	return cursorConnectFrame(toBinary(AgentServerMessageSchema, message));
}

/** Cursor's HTTP 200 Connect end-stream refusal carrying structured ErrorDetails. */
function cursorRefusalFrame(code: CursorError, title: string, detail: string, isRetryable: boolean): Buffer {
	const errorDetails = create(ErrorDetailsSchema, {
		error: code,
		details: create(CustomErrorDetailsSchema, { title, detail, isRetryable }),
	});
	const encoded = {
		type: "type.googleapis.com/aiserver.v1.ErrorDetails",
		value: Buffer.from(toBinary(ErrorDetailsSchema, errorDetails)).toString("base64"),
	};
	const payload = Buffer.from(
		JSON.stringify({ error: { code: "invalid_argument", message: "Error", details: [encoded] } }),
	);
	return cursorConnectFrame(payload, 0b00000010);
}

function codex(action: boolean) {
	const item = action
		? {
				type: "function_call",
				id: "fc_1",
				call_id: "call_1",
				name: "read",
				arguments: JSON.stringify({ path: "action.txt" }),
			}
		: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				content: [{ type: "output_text", text: "BoardWalk checked." }],
			};
	return events([
		{
			type: "response.output_item.added",
			output_index: 0,
			item: action ? { ...item, arguments: "" } : { ...item, content: [] },
		},
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: {
				id: action ? "resp_1" : "resp_2",
				status: "completed",
				usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 },
			},
		},
	]);
}

const account = (name: string): OAuthCredential => ({
	type: "oauth",
	access: `unit-${name}`,
	refresh: "test",
	expires: Date.now() + 3_600_000,
	accountId: name,
	email: `${name}@example.test`,
});

async function harness(
	mode:
		| "denied"
		| "cancel"
		| "followup"
		| "reviewer"
		| "reviewer-unavailable"
		| "reviewer-quota"
		| "reviewer-untyped"
		| "reviewer-billed-unavailable"
		| "ordinary-unavailable"
		| "terminal"
		| "dialect"
		| "partial"
		| "sse"
		| "bare"
		| "stall"
		| "action"
		| "billed"
		| "async"
		| "normal"
		| "sibling"
		| "parallel"
		| "lost"
		| "cursor"
		| "cursor-retryable"
		| "cursor-partial"
		| "cursor-review" = "denied",
) {
	const dir = await TempDir.create("omp-managed-denial-");
	const cursorMode = mode.startsWith("cursor");
	const reviewerSuiteMode =
		mode === "reviewer" ||
		mode === "reviewer-unavailable" ||
		mode === "reviewer-quota" ||
		mode === "reviewer-untyped" ||
		mode === "reviewer-billed-unavailable";
	cleanups.push(() => dir.remove());
	const rootId = crypto.randomUUID();
	const calls: string[] = [];
	const caller = new AbortController();
	const chatRequests: { effort?: string; read: boolean }[] = [];
	const hooks: string[][] = [];
	const reads = vi.spyOn(ReadTool.prototype, "execute");
	const simultaneous = Promise.withResolvers<void>();
	let cursorBaseUrl: string | undefined;
	let cursorRequests = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 204 });
			const body = (await request.json()) as {
				model: string;
				input?: unknown[];
				messages?: unknown[];
				tools?: { function?: { name: string } }[];
				reasoning_effort?: string;
			};
			calls.push(body.model);
			if (mode === "reviewer" || mode === "terminal") return refusal();
			if (body.model === sol && mode === "dialect") {
				const read = body.tools?.some(t => t.function?.name === "read") ?? false;
				chatRequests.push({ effort: body.reasoning_effort, read });
				if (!read) return refusal();
				const done = JSON.stringify(body.messages).includes("Only one action");
				const delta = done
					? { role: "assistant", content: "Checked the file." }
					: {
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_read",
									type: "function",
									function: { name: "read", arguments: JSON.stringify({ path: "action.txt" }) },
								},
							],
						};
				const chunk = (delta: object, finish_reason: string | null) =>
					`data: ${JSON.stringify({ id: "dialect", object: "chat.completion.chunk", model: sol, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
				return new Response(chunk(delta, null) + chunk({}, done ? "stop" : "tool_calls") + "data: [DONE]\n\n", {
					headers: { "content-type": "text/event-stream" },
				});
			}
			if (body.model === sol)
				return codex(mode !== "parallel" && !JSON.stringify(body.input).includes("Only one action"));
			if (body.model !== haiku) return new Response(null, { status: 400 });
			if (mode === "cancel") {
				caller.abort();
				return refusal();
			}
			if (mode === "followup" && calls.length > 1) return refusal();
			if (mode === "bare") return new Response("rate limit", { status: 429 });
			if (mode === "stall") {
				const stream = new ReadableStream<Uint8Array>({
					start(writer) {
						writer.enqueue(new TextEncoder().encode(JSON.stringify(denied)));
					},
				});
				return new Response(stream, { status: 429, headers: { "content-type": "application/json" } });
			}
			if (mode === "billed") return Response.json({ ...denied, usage: { input_tokens: 1 } }, { status: 429 });
			if (mode === "reviewer-unavailable" || mode === "ordinary-unavailable")
				return Response.json(modelUnavailable, { status: 503 });
			if (mode === "reviewer-quota") return Response.json(quotaExceeded, { status: 429 });
			if (mode === "reviewer-untyped")
				return Response.json({ error: { message: "model_unavailable quota_exceeded" } }, { status: 429 });
			if (mode === "reviewer-billed-unavailable")
				return Response.json({ ...modelUnavailable, usage: { input_tokens: 1 } }, { status: 503 });
			if (mode === "sse") return events([denied]);
			if (mode === "parallel") {
				if (calls.filter(model => model === haiku).length === 2) simultaneous.resolve();
				await simultaneous.promise;
			}
			if (
				mode === "denied" ||
				mode === "dialect" ||
				mode === "lost" ||
				mode === "parallel" ||
				(mode === "sibling" && calls.length === 1) ||
				(mode === "action" && calls.length > 1)
			)
				return refusal();
			const tool = mode === "action";
			return events([
				{
					type: "message_start",
					message: {
						id: "m1",
						role: "assistant",
						type: "message",
						model: haiku,
						content: [],
						usage: { input_tokens: 2, output_tokens: 0 },
					},
				},
				{
					type: "content_block_start",
					index: 0,
					content_block: tool
						? { type: "tool_use", id: "tool_1", name: "read", input: {} }
						: { type: "text", text: "" },
				},
				{
					type: "content_block_delta",
					index: 0,
					delta: tool
						? { type: "input_json_delta", partial_json: '{"path":"action.txt"}' }
						: { type: "text_delta", text: "Hello" },
				},
				...(mode === "partial"
					? [denied]
					: [
							{ type: "content_block_stop", index: 0 },
							{
								type: "message_delta",
								delta: { stop_reason: tool ? "tool_use" : "end_turn" },
								usage: { output_tokens: 2 },
							},
							{ type: "message_stop" },
						]),
			]);
		},
	});
	cleanups.push(() => server.stop(true));
	const baseUrl = server.url.origin;
	if (cursorMode) {
		const cursorServer = http2.createServer();
		const sessions = new Set<http2.ServerHttp2Session>();
		cursorServer.on("session", session => {
			sessions.add(session);
			session.on("close", () => sessions.delete(session));
		});
		cursorServer.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
			stream.on("data", () => {});
			if (headers[":path"] !== "/agent.v1.AgentService/Run") {
				stream.respond({ ":status": 404 });
				stream.end();
				return;
			}
			cursorRequests++;
			stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
			if (mode === "cursor-partial") stream.write(cursorTextFrame("partial reply"));
			stream.write(
				mode === "cursor-retryable"
					? cursorRefusalFrame(
							CursorError.ERROR_RATE_LIMITED,
							"Capacity reached",
							"Retry this request shortly",
							true,
						)
					: cursorRefusalFrame(
							CursorError.ERROR_RATE_LIMITED_CHANGEABLE,
							"Usage limit reached",
							"You've hit your usage limit for Sonnet. Your usage limits will reset when your monthly cycle ends on 1/18/2027.",
							false,
						),
			);
			stream.end();
		});
		const listening = Promise.withResolvers<void>();
		cursorServer.once("error", listening.reject);
		cursorServer.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = cursorServer.address();
		if (!address || typeof address === "string") throw new Error("expected cursor fixture port");
		cursorBaseUrl = `http://127.0.0.1:${address.port}`;
		cleanups.push(async () => {
			for (const session of sessions) session.destroy();
			const closed = Promise.withResolvers<void>();
			cursorServer.close(() => closed.resolve());
			await closed.promise;
		});
	}
	const doFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				if (new URL(input instanceof Request ? input.url : String(input)).origin !== baseUrl)
					throw new Error("Non-loopback fetch refused");
				return doFetch(input, init);
			},
			{ preconnect: doFetch.preconnect },
		),
	);
	const auth = await AuthStorage.create(":memory:", { usagePoolKeyPath: dir.join("pool.key") });
	cleanups.push(() => auth.close());
	vi.spyOn(oauth, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
		const value = credentials[provider];
		return value ? { newCredentials: value, apiKey: value.access } : null;
	});
	vi.spyOn(auth.keys, "prefetchUsage").mockResolvedValue(undefined);
	await auth.credentials.set("anthropic", [account("a")]);
	if (cursorMode) await auth.credentials.set("cursor", [account("cursor")]);
	const destination = mode === "dialect" ? "second-loopback" : "openai-codex";
	auth.keys.setRuntime(destination, "test-key");
	const models: Model[] = [
		buildModel({
			id: haiku,
			name: "Claude Haiku 5.5",
			provider: "anthropic",
			api: "anthropic-messages",
			baseUrl,
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: mode === "async" ? [Effort.Low, Effort.Medium] : [Effort.Medium] },
			contextWindow: 128000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}),
		buildModel({
			id: sol,
			name: "GPT-6.2 Sol",
			provider: destination,
			api: mode === "dialect" ? "openai-completions" : "openai-codex-responses",
			baseUrl: mode === "dialect" ? `${baseUrl}/v1` : baseUrl,
			preferWebsockets: false,
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Medium] },
			contextWindow: 128000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}),
	];
	if (cursorMode) {
		models[0] = buildModel({
			id: cursorModel,
			name: "Grok 4.7 Fast",
			provider: "cursor",
			api: "cursor-agent",
			baseUrl: cursorBaseUrl!,
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Medium] },
			contextWindow: 128000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	}
	if (mode === "terminal") {
		auth.keys.setRuntime("lunaroute", "test-key");
		models[1] = buildModel({
			id: "glm-5.3",
			name: "GLM 5.3",
			provider: "lunaroute",
			api: "anthropic-messages",
			baseUrl,
			input: ["text", "image"],
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Medium] },
			contextWindow: 128000,
			maxTokens: 8192,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	}
	const registry = new ModelRegistry(auth, dir.join("models.yml"));
	vi.spyOn(registry, "getAvailable").mockImplementation(() => models);
	vi.spyOn(registry, "getAll").mockImplementation(() => models);
	vi.spyOn(registry, "find").mockImplementation((provider, id) =>
		models.find(m => m.provider === provider && m.id === id),
	);
	const settings = Settings.isolated({
		"models.offline": true,
		"task.perCallModel": "on",
		"task.batch": true,
		"task.structured": false,
		"task.workerThreads": 0,
		"task.maxRecursionDepth": 3,
		"compaction.enabled": false,
		"advisor.enabled": false,
		"retry.enabled": true,
		"task.perCallModelAllow": models.map(m => `${m.provider}/${m.id}`),
	});
	await Bun.write(dir.join("action.txt"), "Only one action");
	const overlay = dir.join("overlay.json");
	await Bun.write(
		overlay,
		JSON.stringify({
			version: 2,
			...(mode === "terminal" ? { lastResortRoute: "lunaroute/glm-5.3" } : {}),
			tasks: reviewerSuiteMode
				? [{ id: "reviews", tiers: { B: [`anthropic/${haiku}`, `openai-codex/${sol}`] } }]
				: mode === "cursor-review"
					? [{ id: "reviews", tiers: { B: [`cursor/${cursorModel}`] } }]
					: cursorMode
						? [{ id: "software-engineering", tiers: { B: ["Grok 4.7 Fast", "GPT-6.2 Sol"] } }]
						: [{ id: "software-engineering", tiers: { C: ["Claude Haiku 5.5"], B: ["GPT-6.2 Sol"] } }],
		}),
	);
	const store = dir.join("routing.sqlite");
	let catalog = path.join(checkout!, "apps/cli/tests/fixtures/model-preferences.json");
	if (mode === "dialect" || cursorMode) {
		const data = await Bun.file(catalog).json();
		if (mode === "dialect") {
			data.providers[destination] = { billing: "local", vendor: null, label: "Second loopback", envKeys: [] };
			data.harnesses.omp.providers.push(destination);
			data.routes.push({ provider: destination, slug: sol, name: "GPT-6.2 Sol" });
		} else {
			if (!data.harnesses.omp.providers.includes("cursor")) data.harnesses.omp.providers.push("cursor");
			if (
				!data.routes.some(
					(r: { provider: string; slug: string }) => r.provider === "cursor" && r.slug === cursorModel,
				)
			)
				data.routes.push({ provider: "cursor", slug: cursorModel, name: "Grok 4.7 Fast" });
		}
		catalog = dir.join("catalog.json");
		await Bun.write(catalog, JSON.stringify(data));
	}
	const argv = [
		path.join(checkout!, "apps/cli/bin/borg"),
		"model",
		"policy",
		"--catalog",
		catalog,
		"--overlay",
		overlay,
		"--store",
		store,
		"--protocol",
		"2",
	];
	if (mode === "lost") {
		// The real CLI commits first. Drop only that stdout; the engine must repeat these exact bytes.
		const shim = dir.join("drop-reply.js");
		await Bun.write(
			shim,
			`
			const bytes = await Bun.stdin.text();
			const result = Bun.spawnSync(process.argv.slice(2), {stdin:Buffer.from(bytes),stdout:"pipe"});
			if (result.exitCode) process.exit(result.exitCode);
			if (JSON.parse(bytes).attempt === 2) {
				const file = Bun.file(import.meta.dir + "/first-input");
				if (!await file.exists()) { await Bun.write(file, bytes); await Bun.sleep(15000); }
				if (await file.text() !== bytes) process.exit(2);
			}
			process.stdout.write(result.stdout);
		`,
		);
		argv.unshift(process.execPath, shim);
	}
	if (reviewerSuiteMode || mode === "cursor-review") {
		await Bun.write(
			dir.join(".borg/omp/sessions.json"),
			JSON.stringify([{ ompSessionFile: `/fixture/date_${rootId}.jsonl`, modelId: "gemini-4-carbon" }]),
		);
		argv.unshift("/usr/bin/env", `HOME=${dir.path()}`);
	}
	const root = new ManagedRoot(argv);
	const journal = memoryStore();
	root.journal.attach(journal);
	root.attach(() => rootId);
	cleanups.push(() => root.detach());
	const roles = ["computer-use", "research-browser", "task", "reviewer"];
	if (mode === "async") roles.push("scout");
	const agents = roles.map(name => ({
		...testAgent(name),
		model: ["missing/frontmatter"],
		tools: ["read"],
		blocking: true,
	}));
	mockDiscovery(agents);
	const session = taskSession(undefined, {
		cwd: dir.path(),
		settings,
		authStorage: auth,
		modelRegistry: registry,
		getActiveModel: () => models[1],
		getSessionId: () => rootId,
		getRootSessionId: () => undefined,
		taskDepth: 0,
		restrictToolNames: true,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		getSessionAgents: () => [],
		emitBeforeSubagentSpawn: async (event: { patterns: string[] }) => {
			hooks.push(event.patterns);
		},
	});
	const tool = TaskTool.withAgents(session, agents);
	const rendered: string[] = [];
	const run = async (name = "BoardWalk", agent = "computer-use") => {
		const result = await tool.execute(crypto.randomUUID(), {
			context: "Check the screen.",
			tasks: [{ name, task: "Check the view.", agent }],
		} as TaskParams);
		const details = result.details as TaskToolDetails | undefined;
		rendered.push(JSON.stringify(result.content));
		if (!details?.results?.length) throw new Error(JSON.stringify(result.content));
		return details.results[0]!;
	};
	const offers = async (agent = "computer-use") =>
		buildAgentOffers(
			session,
			await resolveEffectiveSubagentPolicy({ session, invocationKind: "task", assignment: "", agent }),
		);
	const bind = async () => {
		const plan = "README/Plans/101-test.md";
		await initRepo(dir.path());
		const text = await Bun.file(
			path.join(checkout!, "apps/cli/tests/fixtures/plan-assignments/101-four-column.md"),
		).text();
		await Bun.write(
			dir.join(plan),
			text.replace(
				"| Whole phase | software-engineering | Hard | high |",
				[
					"| First | software-engineering | Trivial | medium |",
					"| Second | software-engineering | Trivial | medium |",
					"| Third | software-engineering | Trivial | medium |",
					"| Healthy | software-engineering | Moderate | medium |",
				].join("\n"),
			),
		);
		await git(dir.path(), ["add", plan]);
		await git(dir.path(), ["commit", "-qm", "fixture"]);
		await createBeginPlanPhaseTool(root).execute("bind", { path: plan, phase: 1 }, undefined, {
			sessionManager: { getCwd: () => session.cwd },
		} as never);
		return root.bindings.get(session.cwd)!;
	};
	return {
		root,
		caller,
		rendered,
		auth,
		session,
		store,
		agents,
		models,
		offers,
		run,
		reads,
		calls,
		chatRequests,
		hooks,
		get cursorRequests() {
			return cursorRequests;
		},
		bind,
		tool,
		journal,
	};
}

it("selects protocol 2 only on a paired launch, including managed-blocked probes", () => {
	expect(routingProtocol(["/test/--protocol", "2"])).toBe(1);
	expect(() => routingProtocol(["/test", "--protocol", "2", "extra"])).toThrow();
	expect(routingProtocol(parseSubagentPolicy('{"blocked":"offline","protocol":2}'))).toBe(2);
	expect(routingProtocol(parseSubagentPolicy('{"blocked":"offline"}'))).toBe(1);
});

it("does not infer rejection from credit, output, status or text alone", async () => {
	for (const body of [
		{},
		{ error: { message: "rate_limit_error" } },
		{ ...denied, credits: 1 },
		{ ...denied, output: ["partial"] },
		{ ...denied, error: { ...denied.error, usage: {} } },
	]) {
		expect(await providerRejection(Response.json(body, { status: 429 }))).toBeUndefined();
	}
	expect(await providerRejection(Response.json(denied))).toBeUndefined();
	expect(await providerRejection(refusal())).toEqual({
		kind: "rate-limited",
		retryAfterMs: delay,
		providerTimed: true,
		modelScoped: true,
	});
	expect(
		await providerRejection(
			Response.json({ error: { type: "usage_limit_reached", message: "Limit" } }, { status: 429 }),
		),
	).toMatchObject({ kind: "quota-exhausted", modelScoped: false, providerTimed: false });
	expect(
		await providerRejection(
			Response.json({ error: { code: "model_unavailable", message: "Retry later" } }, { status: 503 }),
		),
	).toMatchObject({ kind: "model-unavailable", modelScoped: true });
});

it("never treats a partial, oversized or stalled denial as a complete provider rejection", async () => {
	const encoded = new TextEncoder().encode(JSON.stringify(denied));
	const init = { status: 429, headers: { "content-type": "application/json" } };
	const partial = new Response(encoded.subarray(0, encoded.length - 1), init);
	expect(await providerRejection(partial)).toBeUndefined();
	const short = Response.json(denied, {
		...init,
		headers: { ...init.headers, "content-length": String(encoded.length + 1) },
	});
	expect(await providerRejection(short)).toBeUndefined();
	for (const mode of ["timeout", "cancel", "oversize"] as const) {
		let cancelled = false;
		const controller = new AbortController();
		const stream = new ReadableStream<Uint8Array>({
			start(writer) {
				writer.enqueue(encoded);
				if (mode === "oversize") writer.enqueue(new Uint8Array(64 * 1024).fill(32));
			},
			cancel() {
				cancelled = true;
			},
		});
		const pending = providerRejection(new Response(stream, init), controller.signal);
		if (mode === "cancel") controller.abort();
		expect(await pending).toBeUndefined();
		expect(cancelled).toBe(true);
	}
}, 2500);

describe.skipIf(!checkout || !existsSync(path.join(checkout, "apps/cli/bin/borg")))("paired managed policy", () => {
	describe("ordinary async task receipts", () => {
		const parents = useSessionHarness();
		for (const mode of ["async", "reviewer"] as const) {
			it(`journals only each settled worker's managed verdict on ${mode === "async" ? "success" : "provider refusal"}`, async () => {
				const h = await harness(mode);
				const manager = new AsyncJobManager({});
				cleanups.push(async () => {
					await manager.dispose();
				});
				Object.assign(h.session, { asyncJobManager: manager });
				for (const agent of h.agents) agent.blocking = false;
				const run = vi.spyOn(executor, "runSubprocess");
				const { session } = parents.create({ agentId: "Parent" });
				const call = { toolCallId: "ordinary", toolName: "task" };
				const roles = mode === "async" ? ["scout", "computer-use"] : ["reviewer"];
				const args = {
					context: "Review the fixture.",
					tasks: roles.map((agent, index) => ({
						name: `Worker${index}`,
						agent,
						task: "Inspect",
						solutionSpace: "Read only",
					})),
				};
				let latest: TaskToolDetails | undefined;
				const initial = await h.tool.execute(call.toolCallId, args, undefined, partialResult => {
					latest = partialResult.details;
					session.agent.emitExternalEvent({ type: "tool_execution_update", ...call, args, partialResult });
				});
				session.agent.emitExternalEvent({ type: "tool_execution_end", ...call, result: initial });
				expect(initial.details?.async?.state).toBe("running");
				expect(initial.details?.results).toEqual([]);
				expect(initial.details?.progress?.some(row => row.managed !== undefined)).toBe(false);
				const jobs = initial.details!.async!;
				await Promise.all((jobs.jobIds ?? [jobs.jobId]).map(id => manager.getJob(id)!.promise));
				const recorded = jobResults(session.sessionManager.getEntries()).get(call.toolCallId)?.result.details;
				if (!isTaskToolDetails(recorded)) throw new Error("No terminal task job_result");
				expect(recorded.results).toEqual([]);
				expect(recorded.progress?.map(row => row.agent)).toEqual(roles);
				if (mode === "reviewer") {
					expect(h.calls).toEqual([haiku]);
					expect(recorded.async?.state).toBe("failed");
					expect(recorded.progress?.[0]?.managed).toEqual({ state: "failed", served: null });
					return;
				}
				expect(recorded.async?.state).toBe("completed");
				expect(recorded.progress?.map(row => row.managed)).toEqual([
					{ state: "verified", served: { route: `anthropic/${haiku}`, level: "low" } },
					{ state: "verified", served: { route: `anthropic/${haiku}`, level: "medium" } },
				]);
				const first = recorded.progress![0]!;
				const wake = run.mock.calls.find(([options]) => options.id === first.id)?.[0].onWakeJob;
				wake?.({ jobId: "later", state: "running", text: "Later work", progress: { ...first, status: "running" } });
				expect(latest?.async?.jobId).toBe("later");
				expect(latest?.progress?.some(row => row.managed !== undefined)).toBe(false);
				expect(first.managed?.state).toBe("verified");
			}, 15_000);
		}
	});

	it("blocks an auxiliary POST that bypasses payload approval, even to the right route", async () => {
		const h = await harness("dialect");
		const model = h.models[1]!;
		const gate = new ManagedSessionGate(
			authorization({ protocol: 2, route: `second-loopback/${sol}` }),
			h.session.settings,
			undefined,
			undefined,
			h.session.modelRegistry,
		);
		const attempt = gate.transport(model, { reasoning: Effort.Medium }, false)!;
		await expect(
			attempt.fetch!(`${model.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: sol }) }),
		).rejects.toThrow("bypassed payload approval");
		expect(h.calls).toEqual([]);
		model.thinking = { ...model.thinking!, unverified: true };
		expect((await h.offers()).map(o => o.route)).toEqual([`anthropic/${haiku}`]);
	});
	it("unknown Chat Completions dialect: only the actual approved tool-bearing requests reach the host", async () => {
		const h = await harness("dialect");
		expect(h.models[1]!.thinking?.dialectUnverified).toBe(true);
		const result = await h.run();
		expect(h.calls, result.error ?? result.output).toEqual([haiku, sol, sol]);
		expect(h.chatRequests).toEqual([
			{ effort: "medium", read: true },
			{ effort: "medium", read: true },
		]);
		expect(result.managed).toMatchObject({
			state: "verified",
			served: { route: `second-loopback/${sol}`, level: "medium" },
		});
		expect(h.reads).toHaveBeenCalledTimes(1);
	}, 10000);
	it("offline explicit allowlists still narrow cross-provider specialist grants", async () => {
		const h = await harness("normal");
		cfgTaskPerCallModelAllow.override(h.session.settings, [`openai-codex/${sol}`]);
		expect((await h.offers()).map(o => o.route)).toEqual([`openai-codex/${sol}`]);
		cfgTaskPerCallModelAllow.override(h.session.settings, [`anthropic/${haiku}`]);
		expect((await h.run()).managed?.state).toBe("verified");
		expect(h.calls).toEqual([haiku]);
	}, 10000);
	it("offline BoardWalk: Codex parent, denied Haiku, one fresh Codex authorization and one read", async () => {
		const h = await harness();
		const before = Date.now();
		const result = await h.run();
		expect(h.calls, result.error ?? result.output).toEqual([haiku, sol, sol]);
		expect(cfgRetryEnabled.get(h.session.settings)).toBe(true);
		expect(AgentRegistry.global().get(result.id)?.session).toMatchObject({ autoRetryEnabled: false });
		expect(result.exitCode).toBe(0);
		expect(result.managed).toMatchObject({
			tier: "B",
			state: "verified",
			served: { route: `openai-codex/${sol}`, level: "medium" },
		});
		expect(result.managed?.reason).toMatch(/Haiku|haiku/);
		expect(result.managed?.reason).toContain("rate-limited");
		expect(h.reads).toHaveBeenCalledTimes(1);
		expect(h.hooks).toEqual([[`anthropic/${haiku}:medium`]]);
		expect(h.root.children.get(result.id)).toMatchObject({ route: `openai-codex/${sol}`, attempt: 2 });
		const db = new Database(h.store, { readonly: true });
		try {
			expect(db.query("SELECT attempt,state FROM holds ORDER BY attempt").all()).toEqual([
				{ attempt: 1, state: "spent" },
				{ attempt: 2, state: "spent" },
			]);
		} finally {
			db.close();
		}
		expect((await h.offers()).map(o => o.route)).toEqual([`openai-codex/${sol}`]);
		expect(h.auth.usage.credentialPools("anthropic", "other")[0]?.blocked).toBeUndefined();
		const next = await h.run("Second");
		expect(next.managed?.tier).toBe("B");
		expect(h.calls.filter(m => m === haiku)).toHaveLength(1);
		await h.auth.credentials.set("anthropic", [account("a"), account("b")]);
		expect((await h.offers()).filter(o => o.route.endsWith(haiku))).toHaveLength(1);
		vi.spyOn(Date, "now").mockReturnValue(before + delay + 30_000);
		expect((await h.offers()).filter(o => o.route.endsWith(haiku))).toHaveLength(2);
	}, 20_000);
	it("replaces a Cursor Connect end-stream usage limit without replaying the rejected first request", async () => {
		const h = await harness("cursor");
		const result = await h.run("CursorLimit", "task");
		expect(h.cursorRequests, result.error ?? result.output).toBe(1);
		expect(h.calls, result.error ?? result.output).toEqual([sol, sol]);
		expect(result.exitCode).toBe(0);
		expect(result.managed).toMatchObject({
			tier: "B",
			state: "verified",
			served: { route: `openai-codex/${sol}`, level: "medium" },
		});
		expect(result.managed?.reason).toContain("quota-exhausted");
		expect(h.reads).toHaveBeenCalledTimes(1);
		expect(h.root.children.get(result.id)).toMatchObject({ route: `openai-codex/${sol}`, attempt: 2 });
		expect(h.auth.usage.credentialPools("cursor", cursorModel)[0]?.blocked).toBe(true);
		expect((await h.offers("task")).map(o => o.route)).toEqual([`openai-codex/${sol}`]);
		const db = new Database(h.store, { readonly: true });
		try {
			expect(db.query("SELECT attempt,state FROM holds ORDER BY attempt").all()).toEqual([
				{ attempt: 1, state: "spent" },
				{ attempt: 2, state: "spent" },
			]);
		} finally {
			db.close();
		}
	}, 20_000);
	it("replaces a retryable Cursor Connect refusal on the managed first request", async () => {
		const h = await harness("cursor-retryable");
		const result = await h.run("CursorRetry", "task");
		expect(h.cursorRequests, result.error ?? result.output).toBe(1);
		expect(h.calls, result.error ?? result.output).toEqual([sol, sol]);
		expect(result.exitCode).toBe(0);
		expect(result.managed).toMatchObject({
			tier: "B",
			state: "verified",
			served: { route: `openai-codex/${sol}`, level: "medium" },
		});
		expect(result.managed?.reason).toContain("rate-limited");
		expect(h.reads).toHaveBeenCalledTimes(1);
		expect(h.auth.usage.credentialPools("cursor", cursorModel)[0]?.blocked).toBe(true);
	}, 20_000);
	it("does not block a Cursor credential after accepted partial output", async () => {
		const h = await harness("cursor-partial");
		const result = await h.run("CursorPartial", "task");
		expect(h.cursorRequests, result.error ?? result.output).toBe(1);
		expect(result.managed?.state).toBe("failed");
		expect(h.calls).toEqual([]);
		expect(h.auth.usage.credentialPools("cursor", cursorModel)[0]?.blocked).toBeUndefined();
	}, 20_000);
	it("records a Cursor refusal block even when the attempt cannot be replaced", async () => {
		const h = await harness("cursor-review");
		const result = await h.run("Review", "reviewer");
		expect(h.cursorRequests, result.error ?? result.output).toBe(1);
		expect(result.managed).toMatchObject({ state: "failed", served: null });
		expect(h.calls).toEqual([]);
		expect(h.auth.usage.credentialPools("cursor", cursorModel)[0]?.blocked).toBe(true);
	}, 20_000);
	it("does not replace a Cursor message refusal when provider hooks observed the request", async () => {
		const h = await harness("cursor");
		const gate = new ManagedSessionGate(
			authorization({ protocol: 2, route: `cursor/${cursorModel}` }),
			h.session.settings,
			undefined,
			undefined,
			h.session.modelRegistry,
		);
		gate.transport(h.models[0]!, { reasoning: Effort.Medium }, true);
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "cursor-agent",
			provider: "cursor",
			model: cursorModel,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			timestamp: Date.now(),
			errorStatus: 429,
			errorMessage: "Cursor RATE_LIMITED_CHANGEABLE: usage limit",
		};
		markProviderRejection(message, {
			kind: "quota-exhausted",
			modelScoped: false,
			retryAfterMs: 30 * 60 * 1000,
			providerTimed: false,
		});
		expect(await gate.takeRejection(message)).toBeUndefined();
	}, 20_000);
	for (const mode of ["sse", "partial", "action", "bare", "billed", "stall"] as const) {
		it(`does not replace ${mode}`, async () => {
			const h = await harness(mode);
			const result = await h.run();
			expect(h.calls, result.error ?? result.output).toEqual(mode === "action" ? [haiku, haiku] : [haiku]);
			expect(h.reads).toHaveBeenCalledTimes(mode === "action" ? 1 : 0);
			expect(result.managed?.state).toBe("failed");
			expect(result.aborted).not.toBe(true);
			expect(h.rendered[0]).not.toMatch(/still live|to resume|cancelled/i);
			if (mode !== "sse" && mode !== "partial") {
				expect(result.error).toMatch(/HTTP 429.*not replayed/);
				expect(h.rendered[0]).toContain("HTTP 429");
			}
			expect(h.auth.usage.credentialPools("anthropic", haiku)[0]?.blocked).toBe(
				mode === "action" ? true : undefined,
			);
			expect(h.auth.usage.credentialPools("anthropic", "other")[0]?.blocked).toBeUndefined();
		}, 10_000);
	}
	it("preserves an actual caller cancellation during the first send", async () => {
		const h = await harness("cancel");
		const { result } = await runStructuredSubagent({
			session: h.session,
			invocationKind: "eval",
			assignment: "Check",
			agent: "computer-use",
			structured: false,
			signal: h.caller.signal,
		});
		expect(h.calls).toEqual([haiku]);
		expect(result.aborted).toBe(true);
		expect(result.managed?.state).toBe("cancelled");
	}, 10_000);

	it("keeps owner pins exact and reports a denied pin without a resume hint", async () => {
		const h = await harness();
		const pin = { ...testAgent("owner-pin"), model: [`anthropic/${haiku}:medium`], thinkingLevel: Effort.Medium };
		h.session.getSessionAgents = () => [pin];
		const result = await h.run("Pinned", pin.name);
		expect(h.calls).toEqual([haiku]);
		expect(result.managed?.state).toBe("failed");
		expect(result.error).toMatch(/HTTP 429.*not replayed/);
		expect(h.rendered[0]).not.toMatch(/to resume|cancelled|rate limit for this model/i);
	}, 10_000);

	for (const mode of ["reviewer", "terminal"] as const) {
		it(`reports a denied ${mode} without retrying or suggesting resume`, async () => {
			const h = await harness(mode);
			if (mode === "terminal") cfgTaskPerCallModelAllow.override(h.session.settings, ["lunaroute/glm-5.3"]);
			const result = await h.run("Exact", mode === "reviewer" ? "reviewer" : "computer-use");
			expect(h.calls).toEqual([mode === "reviewer" ? haiku : "glm-5.3"]);
			expect(result.managed?.state).toBe("failed");
			expect(result.error).toMatch(/HTTP 429.*not replayed/);
			expect(h.rendered[0]).not.toMatch(/to resume|cancelled|rate limit for this model/i);
			expect(h.root.children.get(result.id)?.retry).toBeUndefined();
		}, 10_000);
	}

	for (const [mode, expectedKind, expectedCooldown] of [
		["reviewer-unavailable", "model-unavailable", "model unavailable"],
		["reviewer-quota", "quota-exhausted", "quota exhausted"],
	] as const) {
		it(`replaces a typed pre-spend review ${expectedKind} through the real executor, releases attempt 1, and cools only the first route`, async () => {
			const h = await harness(mode);
			const result = await h.run("ReviewSwap", "reviewer");
			expect(h.calls, result.error ?? result.output).toEqual([haiku, sol, sol]);
			expect(result.exitCode, result.error ?? result.output).toBe(0);
			expect(result.managed).toMatchObject({
				state: "verified",
				class: "reviews",
				tier: "B",
				chosen: { route: `openai-codex/${sol}`, level: "medium" },
				served: { route: `openai-codex/${sol}`, level: "medium" },
			});
			expect(result.managed?.reason).toContain(expectedKind);
			expect(h.reads).toHaveBeenCalledTimes(1);
			expect(h.hooks).toEqual([[`anthropic/${haiku}:medium`]]);
			const winner = h.root.children.get(result.id);
			expect(winner).toMatchObject({ route: `openai-codex/${sol}`, attempt: 2 });
			const winnerDigest = winner?.reviewRetry?.digest;
			expect(winnerDigest).toBeDefined();
			expect(winner?.retry).toBeUndefined();
			const db = new Database(h.store, { readonly: true });
			try {
				const holds = db
					.query<
						{
							call: string;
							item: string;
							attempt: number;
							route: string;
							state: string;
							pre_spend_unavailable: number;
						},
						[]
					>("SELECT call, item, attempt, route, state, pre_spend_unavailable FROM holds ORDER BY attempt")
					.all();
				expect(holds).toHaveLength(2);
				const [firstHold, secondHold] = holds;
				expect(firstHold).toBeDefined();
				expect(secondHold).toBeDefined();
				expect(firstHold?.call).toBe(secondHold?.call);
				expect(firstHold?.item).toBe(secondHold?.item);
				expect(
					holds.map(({ attempt, route, state, pre_spend_unavailable }) => ({
						attempt,
						route,
						state,
						pre_spend_unavailable,
					})),
				).toEqual([
					{ attempt: 1, route: `anthropic/${haiku}`, state: "released", pre_spend_unavailable: 1 },
					{ attempt: 2, route: `openai-codex/${sol}`, state: "spent", pre_spend_unavailable: 0 },
				]);
				const dispatches = db
					.query<{ call: string; attempt: number; response: string }, []>(
						"SELECT call, attempt, response FROM dispatches ORDER BY attempt",
					)
					.all();
				expect(dispatches).toHaveLength(2);
				const [firstDispatch, secondDispatch] = dispatches;
				expect(firstDispatch?.call).toBe(firstHold?.call);
				expect(secondDispatch?.call).toBe(firstHold?.call);
				const parsed = dispatches.map(
					row => JSON.parse(row.response) as { decisions: Array<Record<string, unknown>> },
				);
				expect(parsed.map(d => d.decisions.length)).toEqual([1, 1]);
				const [firstParsed, secondParsed] = parsed;
				expect(firstParsed?.decisions[0]).toMatchObject({
					item: firstHold?.item,
					route: `anthropic/${haiku}`,
					class: "reviews",
					tier: "B",
					retry: { digest: winnerDigest, tiers: ["B"] },
				});
				expect(secondParsed?.decisions[0]).toMatchObject({
					item: firstHold?.item,
					route: `openai-codex/${sol}`,
					class: "reviews",
					tier: "B",
					retry: { digest: winnerDigest, tiers: ["B"] },
				});
				expect(db.query("SELECT route, reason FROM review_cooldowns ORDER BY route").all()).toEqual([
					{ route: `anthropic/${haiku}`, reason: expectedCooldown },
				]);
			} finally {
				db.close();
			}
		}, 20_000);
	}

	for (const [mode, expectedStatus] of [
		["reviewer-untyped", 429],
		["reviewer-billed-unavailable", 503],
	] as const) {
		it(`does not replace or cool down a reviewer on ${mode}`, async () => {
			const h = await harness(mode);
			const result = await h.run("ReviewNoSwap", "reviewer");
			expect(h.calls, result.error ?? result.output).toEqual([haiku]);
			expect(result.exitCode).not.toBe(0);
			expect(result.managed).toMatchObject({ state: "failed", served: null });
			expect(result.error).toMatch(new RegExp(`HTTP ${expectedStatus}.*not replayed`));
			expect(h.reads).toHaveBeenCalledTimes(0);
			expect(h.auth.usage.credentialPools("anthropic", haiku)[0]?.blocked).toBeUndefined();
			const db = new Database(h.store, { readonly: true });
			try {
				expect(
					db.query("SELECT attempt, route, state, pre_spend_unavailable FROM holds ORDER BY attempt").all(),
				).toEqual([{ attempt: 1, route: `anthropic/${haiku}`, state: "spent", pre_spend_unavailable: 0 }]);
				expect(db.query("SELECT route, reason FROM review_cooldowns").all()).toEqual([]);
			} finally {
				db.close();
			}
		}, 15_000);
	}

	it("preserves ordinary-only retry authority without review substitution or review cooldown on typed model_unavailable", async () => {
		const h = await harness("ordinary-unavailable");
		const result = await h.run("OrdinarySwap", "computer-use");
		expect(h.calls, result.error ?? result.output).toEqual([haiku, sol, sol]);
		expect(result.exitCode, result.error ?? result.output).toBe(0);
		expect(result.managed).toMatchObject({
			state: "verified",
			class: "software-engineering",
			tier: "B",
			chosen: { route: `openai-codex/${sol}`, level: "medium" },
			served: { route: `openai-codex/${sol}`, level: "medium" },
		});
		expect(result.managed?.reason).toContain("model-unavailable");
		expect(h.reads).toHaveBeenCalledTimes(1);
		const winner = h.root.children.get(result.id);
		expect(winner).toMatchObject({ route: `openai-codex/${sol}`, attempt: 2 });
		expect(winner?.retry).toBeDefined();
		expect(winner?.reviewRetry).toBeUndefined();
		const db = new Database(h.store, { readonly: true });
		try {
			expect(
				db.query("SELECT attempt, route, state, pre_spend_unavailable FROM holds ORDER BY attempt").all(),
			).toEqual([
				{ attempt: 1, route: `anthropic/${haiku}`, state: "spent", pre_spend_unavailable: 0 },
				{ attempt: 2, route: `openai-codex/${sol}`, state: "spent", pre_spend_unavailable: 0 },
			]);
			expect(db.query("SELECT route, reason FROM review_cooldowns").all()).toEqual([]);
		} finally {
			db.close();
		}
	}, 20_000);

	it("reports a follow-up denial as a failure and never replaces the worker", async () => {
		const h = await harness("followup");
		const first = await h.run();
		const grant = await reauthorizeManagedSubagent({
			root: h.root,
			session: h.session,
			childId: first.id,
			call: "next",
			item: "0",
		});
		expect(grant.retry).toBeUndefined();
		const follow = await runAuthorizedFollowUp(h.root, grant, () =>
			runSubagentFollowUpTurn({
				id: first.id,
				agent: h.agents[0]!,
				message: "New work",
				managedAuthorization: grant,
			}),
		);
		expect(h.calls).toEqual([haiku, haiku]);
		expect(follow.aborted).not.toBe(true);
		expect(follow.error).toMatch(/HTTP 429.*not replayed/);
	}, 10_000);

	it("rejects declared vision stripped on the wire at specialist preflight and before send", async () => {
		const h = await harness("dialect");
		const model = h.models[1]! as Model<"openai-completions">;
		const route = `second-loopback/${sol}`;
		expect(model.input).toContain("image");
		const specialists = ["computer-use", "research-browser"];
		for (const agent of specialists) expect((await h.offers(agent)).map(o => o.route)).toContain(route);

		// The session still has its original model, but the registry's transport no longer sends images.
		h.models[1] = { ...model, compat: { ...model.compat, stripImageInput: true } };
		for (const agent of specialists) {
			expect((await h.offers(agent)).map(o => o.route)).toEqual([`anthropic/${haiku}`]);
			const gate = new ManagedSessionGate(
				authorization({ protocol: 2, agent, route }),
				h.session.settings,
				undefined,
				undefined,
				h.session.modelRegistry,
			);
			expect(() => gate.checkRequest(model, { reasoning: Effort.Medium })).toThrow("image input and tools");
		}
		expect((await h.offers("task")).map(o => o.route)).toContain(route);
		expect(h.calls).toEqual([]);
	});

	it("requires trusted definitions, actual image input, and tools for either specialist", async () => {
		const h = await harness();
		h.models[0]!.input = ["text"];
		h.models[1]!.supportsTools = false;
		for (const name of ["computer-use", "research-browser"]) expect(await h.offers(name)).toEqual([]);
		h.agents[0]!.source = "project";
		await expect(h.offers()).rejects.toThrow("trusted");
		expect(h.calls).toEqual([]);
	});

	it("stops with a remedy after the only candidate refuses and never inherits the parent", async () => {
		const h = await harness();
		h.models.splice(1);
		const failed = await h.run();
		expect(h.calls).toEqual([haiku]);
		expect(failed.managed?.state).toBe("failed");
		expect(failed.managed?.served).toBeNull();
		expect(failed.managed?.reason).toContain("not served");
		expect(failed.error ?? failed.output).toMatch(/Settings|sign-in|Last Resort/);
	}, 10_000);

	it("replaces concurrent grouped and singleton denials but never the successful sibling; only winners survive restart", async () => {
		const h = await harness("parallel");
		const binding = await h.bind();
		const result = await h.tool.execute("parallel", {
			context: "Answer briefly.",
			tasks: [
				{ name: "Pair", agent: "task", task: "First two", rows: [1, 2] },
				{ name: "Third", agent: "task", task: "Third", rows: [3] },
				{ name: "Healthy", agent: "task", task: "Fourth", rows: [4] },
			],
		} as TaskParams);
		const details = result.details as TaskToolDetails;
		expect(
			details?.results?.map(r => r.managed?.state),
			JSON.stringify(result.content),
		).toEqual(["verified", "verified", "verified"]);
		expect(h.calls.filter(model => model === haiku)).toHaveLength(2);
		expect(h.calls.filter(model => model === sol)).toHaveLength(3);
		expect(h.hooks).toHaveLength(3);
		expect([...h.root.children.values()].map(g => g.attempt).sort()).toEqual([1, 2, 3]);
		const db = new Database(h.store, { readonly: true });
		try {
			expect(db.query("SELECT state,count(*) AS n FROM holds GROUP BY state").all()).toEqual([
				{ state: "spent", n: 7 },
			]);
			expect(
				db.query("SELECT c.ordinal,h.route FROM row_claims c JOIN holds h ON h.id=c.hold ORDER BY c.ordinal").all(),
			).toEqual([1, 2, 3, 4].map(ordinal => ({ ordinal, route: `openai-codex/${sol}` })));
		} finally {
			db.close();
		}
		const restored = new ManagedRoot(h.root.policy);
		restored.journal.attach(h.journal);
		expect(restored.journal.coverage(binding)).toEqual({
			ok: true,
			served: [{ route: `openai-codex/${sol}`, level: "medium", isFallback: false }],
		});
	}, 20_000);

	it("stays at C on another account and leaves the blocked account out of later offers", async () => {
		const h = await harness("sibling");
		await h.auth.credentials.set("anthropic", [account("a"), account("b")]);
		const result = await h.run();
		expect(result.managed?.state, result.error).toBe("verified");
		expect(result.managed?.tier).toBe("C");
		expect(result.managed?.reason).toContain("rate-limited");
		expect(h.calls).toEqual([haiku, haiku]);
		const offered = (await h.offers()).filter(o => o.route.endsWith(haiku));
		expect(offered).toHaveLength(1);
		expect(offered[0]?.pool).toBe(h.root.children.get(result.id)?.pool ?? "missing");
	}, 10_000);

	it("keeps one detached eval child, then continues the exact worker on a fresh non-retryable authorization", async () => {
		const h = await harness();
		const { result } = await runStructuredSubagent({
			session: h.session,
			invocationKind: "eval",
			assignment: "Check",
			agent: "research-browser",
			structured: false,
			identity: { id: "EvalWorker" },
			detached: true,
			keepAlive: true,
		});
		expect(result.managed?.state, result.error).toBe("verified");
		const grant = await reauthorizeManagedSubagent({
			root: h.root,
			session: h.session,
			childId: result.id,
			call: "pool-next",
			item: "0",
		});
		expect(grant.route).toBe(`openai-codex/${sol}`);
		expect(grant.retry).toBeUndefined();
		const follow = await runAuthorizedFollowUp(h.root, grant, () =>
			runSubagentFollowUpTurn({
				id: result.id,
				agent: h.agents[1]!,
				message: "Next batch",
				managedAuthorization: grant,
			}),
		);
		expect(follow.exitCode, follow.error).toBe(0);
		expect(h.calls).toEqual([haiku, sol, sol, sol]);
		expect(h.hooks).toHaveLength(1);
	}, 12_000);

	it("revokes every attempt synchronously, then awaits all holds despite a lost and an invalid acknowledgement", async () => {
		const h = await harness();
		h.root.arm();
		await h.bind();
		const prepared = await prepareManagedSubagents({
			root: h.root,
			session: h.session,
			call: "end-all",
			specs: [[1, 2], [3], [4]].map((rows, index) => ({
				item: String(index),
				rows,
				request: { session: h.session, agent: "task", invocationKind: "task", assignment: "Read" },
			})),
		});
		const signals = prepared.map(p => h.root.revocation(p.attempt!.id));
		h.root.journal.markSpent(prepared[0]!.attempt!.id);
		const run = policy.runReconciledPolicyOperation;
		const settled: unknown[] = [];
		vi.spyOn(policy, "runReconciledPolicyOperation").mockImplementation(async (...args) => {
			const reply = await run(...args);
			settled.push(args[1].outcome);
			if (args[1].hold === prepared[0]!.attempt!.holds[0]) throw new Error("private diagnostic");
			if (args[1].hold === prepared[1]!.attempt!.holds[0]) return { ...reply, hold: "wrong" };
			return reply;
		});
		const ending = createEndPlanPhaseTool(h.root).execute("end", {}, undefined, {} as never);
		expect(signals.every(signal => signal.aborted)).toBe(true);
		expect(h.root.armed).toBe(false);
		expect(h.root.bindings.size).toBe(0);
		await expect(ending).rejects.toThrow(/2 of 3 managed attempts.*reconcile/);
		expect(settled.sort()).toEqual(["abandoned", "abandoned", "refused-pre-spend", "refused-pre-spend"]);
		expect(h.calls).toEqual([]);
	}, 12_000);

	it("a failed job registration returns lost cleanup acknowledgements to the task after all siblings settle", async () => {
		const h = await harness();
		const manager = new AsyncJobManager({ retentionMs: 0 });
		cleanups.push(async () => {
			await manager.dispose();
		});
		Object.assign(h.session, { asyncJobManager: manager });
		for (const agent of h.agents) agent.blocking = false;
		vi.spyOn(manager, "register").mockImplementation(() => {
			throw new Error("registration refused");
		});
		const run = policy.runReconciledPolicyOperation;
		const settled: unknown[] = [];
		vi.spyOn(policy, "runReconciledPolicyOperation").mockImplementation(async (...args) => {
			const reply = await run(...args);
			if (args[1].op !== "settle") return reply;
			settled.push(args[1].outcome);
			if (settled.length === 1) throw new Error("private diagnostic");
			if (settled.length === 2) return { ...reply, state: "live" };
			return reply;
		});
		const result = await h.tool.execute("unstarted", {
			context: "Check",
			tasks: ["Left", "Right", "Third"].map(name => ({ name, task: "Check", agent: "task" })),
		} as TaskParams);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toMatch(/2 of 3 managed attempts.*reconcile/);
		expect(JSON.stringify(result.content)).not.toContain("private diagnostic");
		expect(settled).toEqual(["refused-pre-spend", "refused-pre-spend", "refused-pre-spend"]);
		expect(h.calls).toEqual([]);
	}, 10_000);

	it("reopens an interrupted replacement as unknown; only explicit recovery may free its row", async () => {
		const h = await harness();
		const binding = await h.bind();
		const [first] = await prepareManagedSubagents({
			root: h.root,
			session: h.session,
			call: "restart",
			specs: [
				{
					item: "one",
					rows: [1],
					request: { session: h.session, agent: "task", invocationKind: "task", assignment: "Read" },
				},
			],
		});
		h.root.journal.markSpent(first!.attempt!.id);
		const replacement = await replaceRejectedSpawn(
			first!,
			"same-child",
			"rate-limited",
			new AbortController().signal,
		);
		const grant = replacement.authorization;
		if (grant.kind !== "route" || !grant.journalAttempt) throw new Error("Expected a journaled replacement");
		expect(grant.attempt).toBe(2);
		h.root.journal.markSpent(grant.journalAttempt);
		await h.root.journal.durable();
		const transcript = path.join(h.session.cwd, "interrupted.json");
		await Bun.write(transcript, JSON.stringify(h.journal.entries));
		h.root.detach();
		const recovered = new ManagedRoot(h.root.policy);
		const store = memoryStore();
		store.entries = await Bun.file(transcript).json();
		recovered.attachSession(store);
		const ctx = { sessionManager: { getCwd: () => h.session.cwd } } as never;
		const begin = (rebind = false) =>
			createBeginPlanPhaseTool(recovered).execute(
				"resume",
				{ path: binding.path, phase: binding.phase, rebind },
				undefined,
				ctx,
			);
		await begin();
		expect(recovered.journal.attempt(grant.journalAttempt)?.state).toBe("unknown");
		expect(recovered.revocation(grant.journalAttempt).aborted).toBe(true);
		await expect(finishManagedSpawn({ ...replacement, root: recovered }, { spendPossible: false })).rejects.toThrow(
			"unknown",
		);
		expect(
			recovered.journal.settle(grant.journalAttempt, {
				state: "verified",
				served: { route: grant.route, level: grant.level, isFallback: false },
			}),
		).toMatchObject({ applied: false, state: "unknown" });
		expect(recovered.journal.coverage(binding).ok).toBe(false);
		expect(recovered.pauseReason(binding, [1])).toContain("unknown after a restart");
		expect(recovered.unclaimedRows(binding)).toEqual([2, 3, 4]);
		const gate = new ManagedSessionGate(
			grant,
			h.session.settings,
			recovered.journal,
			undefined,
			h.session.modelRegistry,
		);
		expect(() => gate.checkRequest(h.models[1]!, { reasoning: grant.level })).toThrow("phase");
		const db = new Database(h.store, { readonly: true });
		try {
			expect(db.query("SELECT attempt,state FROM holds ORDER BY attempt").all()).toEqual([
				{ attempt: 1, state: "spent" },
				{ attempt: 2, state: "live" },
			]);
			await begin(true);
			expect(db.query("SELECT attempt,state FROM holds ORDER BY attempt").all()).toEqual([
				{ attempt: 1, state: "spent" },
				{ attempt: 2, state: "spent" },
			]);
		} finally {
			db.close();
		}
		expect(recovered.journal.attempt(grant.journalAttempt)?.state).toBe("abandoned");
		expect(recovered.unclaimedRows(recovered.bindings.get(h.session.cwd)!)).toEqual([1, 2, 3, 4]);
		expect(recovered.children.size).toBe(0);
		expect(h.calls).toEqual([]);
	}, 12_000);

	for (const when of ["before", "during"] as const) {
		it(`retains the phase-ended abort reason when revoked ${when} launch`, async () => {
			const h = await harness();
			await h.bind();
			const request = {
				session: h.session,
				agent: "task",
				invocationKind: "task" as const,
				assignment: "Check",
				structured: false,
			};
			const [managed] = await prepareManagedSubagents({
				root: h.root,
				session: h.session,
				call: "revoke",
				specs: [{ item: "one", rows: [1], request }],
			});
			const end = () => createEndPlanPhaseTool(h.root).execute("end", {}, undefined, {} as never);
			let reason: unknown;
			const run = executor.runSubprocess;
			vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
				if (when === "during") await end();
				reason = options.signal?.reason;
				return run(options);
			});
			if (when === "before") await end();
			await expect(runStructuredSubagent({ ...request, managed })).rejects.toThrow("attempt has ended");
			expect(reason).toMatchObject({ name: "ManagedRoutingError", message: "The plan phase ended." });
			expect(h.calls).toEqual([]);
		}, 10_000);
	}

	it("never sends when the terminal acknowledgement is missing, even if SQLite committed", async () => {
		const h = await harness();
		const run = policy.runReconciledPolicyOperation;
		vi.spyOn(policy, "runReconciledPolicyOperation").mockImplementation(async (...args) => {
			const reply = await run(...args);
			return args[1].op === "settle" ? { protocol: 2 } : reply;
		});
		const result = await h.run();
		expect(h.calls).toEqual([haiku]);
		expect(result.exitCode).not.toBe(0);
		expect(result.managed?.state).toBe("failed");
		expect(h.root.children.has(result.id)).toBe(false);
	}, 10_000);

	it("a healthy first response runs once; an incompatible definition after admission cannot send", async () => {
		const h = await harness("normal");
		expect((await h.run()).managed?.state).toBe("verified");
		h.session.emitBeforeSubagentSpawn = async () => {
			h.models[0]!.supportsTools = false;
			return undefined;
		};
		const invalid = await h.run("Changed");
		expect(h.calls).toEqual([haiku]);
		expect(invalid.exitCode).not.toBe(0);
		expect(invalid.managed?.state).toBe("failed");
	}, 10_000);

	it("reconciles a lost replacement reply byte-for-byte with no second launch", async () => {
		const h = await harness("lost");
		const saved = policy.managedPolicyLimits.timeoutMs;
		try {
			policy.managedPolicyLimits.timeoutMs = 2500;
			const result = await h.run();
			expect(result.managed?.state, result.error).toBe("verified");
			expect(h.calls).toEqual([haiku, sol, sol]);
			expect(h.reads).toHaveBeenCalledTimes(1);
			expect(h.hooks).toHaveLength(1);
		} finally {
			policy.managedPolicyLimits.timeoutMs = saved;
		}
	}, 15_000);

	for (const interrupt of ["rebind", "cancel", "journal", "late"] as const) {
		it(`awaits every old hold and blocks a ${interrupt} handoff`, async () => {
			const h = await harness("denied");
			const binding = await h.bind();
			const abort = new AbortController();
			const run = policy.runReconciledPolicyOperation;
			let settlements = 0;
			vi.spyOn(policy, "runReconciledPolicyOperation").mockImplementation(async (...args) => {
				const reply = await run(...args);
				if (args[1].op === "settle" && args[1].outcome === "spent") {
					settlements++;
					if (settlements === 2) {
						expect(h.root.unclaimedRows(binding)).toEqual([3, 4]);
						if (interrupt === "cancel") abort.abort();
						if (interrupt === "journal") h.journal.failFlush = new Error("lost journal");
						if (interrupt === "rebind")
							await run(args[0], {
								op: "phase",
								cwd: binding.cwd,
								plan: binding.path,
								phase: binding.phase,
								rebind: true,
							});
						if (interrupt === "late") return { ...reply, state: "live" };
					}
				}
				return reply;
			});
			await h.tool
				.execute(
					"interrupt",
					{ context: "test", tasks: [{ name: "Group", agent: "task", rows: [1, 2], task: "Pair" }] } as TaskParams,
					abort.signal,
				)
				.catch(error => {
					if (!abort.signal.aborted) throw error;
				});
			expect(settlements).toBe(2);
			expect(h.calls).toEqual([haiku]);
			expect(h.root.journal.coverage(binding).ok).toBe(false);
			expect(h.root.unclaimedRows(binding)).toEqual([1, 2, 3, 4]);
		}, 12_000);
	}
});
