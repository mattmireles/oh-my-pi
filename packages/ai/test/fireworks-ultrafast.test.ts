import * as AIError from "@oh-my-pi/pi-ai/error";
import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	FIREWORKS_ULTRAFAST_BASE_MODEL,
	FIREWORKS_ULTRAFAST_ROUTER,
	FIREWORKS_ULTRAFAST_URL,
	fireworksUltraFastModel,
} from "@oh-my-pi/pi-catalog/fireworks-ultrafast";
import {
	type FireworksUltraFastAttempt,
	type FireworksUltraFastPermit,
	FireworksUltraFastRefusal,
} from "../src/fireworks-ultrafast";
import { stream, streamSimple } from "../src/stream";
import type { AssistantMessage, AssistantMessageEvent, Context, FetchImpl, SimpleStreamOptions } from "../src/types";
import { modelFixture, sseResponse, userContext } from "./helpers/uai9";
import { assistantMessage, toolResult } from "./helpers/tai8";

/**
 * The paid route's promise, on the wire: nothing goes out without a permit, a permitted request goes out
 * once and unchanged, and whatever comes back ends in one outcome that repeats neither the key nor the
 * vendor's words.
 */

const KEY = "fw_SECRET";
const PROMPT = "a private question";

type RouteFetch = (init: RequestInit) => Response | Promise<Response>;

function chunk(delta: object, finish: string | null = null, model = FIREWORKS_ULTRAFAST_BASE_MODEL): object {
	return {
		id: "resp-1",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
}

const answer = (): Response => sseResponse([chunk({ content: "Hello" }), chunk({}, "stop"), "[DONE]"]);

function toolCall(id: string, args: string): object {
	return { tool_calls: [{ index: 0, id, type: "function", function: { name: "lookup", arguments: args } }] };
}

const TOOLS: Context["tools"] = [
	{
		name: "lookup",
		description: "Looks a word up.",
		parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
	},
];

interface Sent {
	url: string;
	init: RequestInit & { proxy?: unknown };
	body: Record<string, unknown>;
}

function wire(respond: RouteFetch): { fetch: FetchImpl; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetch: FetchImpl = async (input, init) => {
		sent.push({ url: String(input), init: init ?? {}, body: JSON.parse(String(init?.body)) });
		return respond(init ?? {});
	};
	return { fetch, sent };
}

function permit(overrides: Partial<FireworksUltraFastPermit> = {}) {
	const attempts: FireworksUltraFastAttempt[] = [];
	const value: FireworksUltraFastPermit = {
		readKey: async () => KEY,
		spend: () => {},
		unsent: () => {},
		// As a transcript keeps it.
		ended: ended => void attempts.push(JSON.parse(JSON.stringify(ended))),
		...overrides,
	};
	return { value, attempts };
}

async function attempt(respond: RouteFetch, options: SimpleStreamOptions = {}, context: Context = userContext(PROMPT)) {
	const { fetch, sent } = wire(respond);
	const { value, attempts } = permit();
	const events: AssistantMessageEvent[] = [];
	const run = streamSimple(fireworksUltraFastModel(), context, { fetch, fireworksUltraFast: value, ...options });
	// Partials are live objects: what a consumer copied when an event came may differ from what it holds later.
	const seen: string[] = [];
	for await (const event of run) {
		events.push(event);
		seen.push(JSON.stringify(event));
	}
	const terminal = events.filter(event => event.type === "done" || event.type === "error");
	return { message: await run.result(), sent, events, seen, terminal, attempts };
}

describe("a permitted request", () => {
	it("goes once to the pinned router with the stored login key and nothing that could move or repeat it", async () => {
		const { message, sent, terminal } = await attempt(
			answer,
			{ reasoning: Effort.High, sessionId: "chat-1", headers: { "x-extra": "1" }, apiKey: "fw_other" },
			{ ...userContext(PROMPT), tools: TOOLS },
		);
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([expect.objectContaining({ type: "text", text: "Hello" })]);
		// The echo names the weights; the transcript keeps the selector the owner selected.
		expect([message.provider, message.model]).toEqual(["fireworks", "deepseek-v4.1-flash-1214-ultrafast"]);
		expect(terminal).toHaveLength(1);

		expect(sent).toHaveLength(1);
		const [{ url, init, body }] = sent;
		expect(url).toBe(FIREWORKS_ULTRAFAST_URL);
		const headers = new Headers(init.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(headers.get("connection")).toBe("close");
		expect(headers.has("x-extra")).toBe(false);
		expect(JSON.stringify([...headers])).not.toContain("fw_other");
		expect({ redirect: init.redirect, keepalive: init.keepalive, proxy: init.proxy }).toEqual({
			redirect: "manual",
			keepalive: false,
			proxy: false,
		});
		expect(body).toMatchObject({
			model: FIREWORKS_ULTRAFAST_ROUTER,
			stream: true,
			reasoning_effort: "high",
			context_length_exceeded_behavior: "error",
		});
		expect(body).not.toHaveProperty("service_tier");
		expect(body).not.toHaveProperty("tool_choice");
	});

	it("accepts the router's own id as the echo, a tool call, and a reply cut at its length", async () => {
		const own = await attempt(() =>
			sseResponse([
				chunk({ content: "Hi" }, null, FIREWORKS_ULTRAFAST_ROUTER),
				chunk({}, "stop", FIREWORKS_ULTRAFAST_ROUTER),
				"[DONE]",
			]),
		);
		expect(own.message.stopReason).toBe("stop");

		const call = await attempt(
			() =>
				sseResponse([
					chunk(toolCall("call_1", '{"q":')),
					chunk({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }),
					chunk({}, "tool_calls"),
					"[DONE]",
				]),
			{},
			{ ...userContext(PROMPT), tools: TOOLS },
		);
		expect(call.message.stopReason).toBe("toolUse");
		expect(call.message.content.find(block => block.type === "toolCall")).toMatchObject({
			id: "call_1",
			name: "lookup",
			arguments: { q: "x" },
		});
		const types = call.events.map(event => event.type);
		expect(types.filter(type => type === "toolcall_start" || type === "toolcall_end")).toEqual([
			"toolcall_start",
			"toolcall_end",
		]);
		expect(types.at(-1)).toBe("done");

		const cut = await attempt(() => sseResponse([chunk({ content: "Hel" }), chunk({}, "length"), "[DONE]"]));
		expect(cut.message.stopReason).toBe("length");
	});

	it("takes usage that comes after the finish, with no choice or an empty one", async () => {
		const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
		const empty = { index: 0, delta: { role: "assistant", content: "", tool_calls: [] }, finish_reason: null };
		for (const choices of [[], [empty], [{ ...empty, finish_reason: "stop" }]]) {
			const { message, terminal } = await attempt(() =>
				sseResponse([chunk({ content: "Hello" }), chunk({}, "stop"), { ...chunk({}), choices, usage }, "[DONE]"]),
			);
			expect(terminal).toHaveLength(1);
			expect(message).toMatchObject({ stopReason: "stop", usage: { output: 2 } });
			expect(message.content).toEqual([expect.objectContaining({ type: "text", text: "Hello" })]);
		}
	});

	it("asks for no effort when the chat has none", async () => {
		const { sent, message } = await attempt(answer, {}, { ...userContext(PROMPT), tools: TOOLS });
		expect(message.stopReason).toBe("stop");
		expect(sent[0]?.body).not.toHaveProperty("reasoning_effort");
		expect(sent[0]?.body).not.toHaveProperty("thinking");
	});

	it("sends the declared effort ladder, maps medium and xhigh to high, and disables with none", async () => {
		for (const [options, wire] of [
			[{ reasoning: Effort.Low }, "low"],
			[{ reasoning: Effort.Medium }, "high"],
			[{ reasoning: Effort.High }, "high"],
			[{ reasoning: Effort.XHigh }, "high"],
			[{ reasoning: Effort.Max }, "max"],
			[{ disableReasoning: true }, "none"],
		] as const) {
			const { sent, message } = await attempt(answer, options);
			expect(message.stopReason).toBe("stop");
			expect(sent[0]?.body.reasoning_effort).toBe(wire);
		}
	});

	it("still lets a payload hook redact text", async () => {
		const { sent, message } = await attempt(answer, {
			onPayload: payload => JSON.parse(JSON.stringify(payload).replaceAll("private", "[redacted]")),
		});
		expect(message.stopReason).toBe("stop");
		expect(JSON.stringify(sent[0]?.body)).toContain("a [redacted] question");
	});
});

describe("a request that fails", () => {
	const vendor = `{"error":{"message":"${KEY} said: ${PROMPT}","code":"overloaded"}}`;
	const status =
		(code: number, headers?: Record<string, string>): RouteFetch =>
		() =>
			new Response(code === 302 ? null : vendor, { status: code, headers });
	const broken =
		(...events: Array<object | string>): RouteFetch =>
		() =>
			sseResponse(events);
	const nativeFailure = (delta: object): object => ({
		...chunk(delta),
		choices: [{ index: 0, delta, finish_reason: null, native_finish_reason: "MALFORMED_FUNCTION_CALL" }],
	});
	const cases: Array<[name: string, respond: RouteFetch, code?: number]> = [
		["a refused key", status(401), 401],
		["no credit", status(402), 402],
		["a rate limit that asks for a retry", status(429, { "retry-after": "0" }), 429],
		["a server error", status(500), 500],
		["an overload", status(503, { "retry-after": "0" }), 503],
		["a bad request", status(400), 400],
		["a redirect", status(302, { location: "https://elsewhere.example/" }), 302],
		["a refused connection", () => Promise.reject(new Error(`ECONNREFUSED ${KEY}`))],
		[
			"a dropped stream",
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: "Hel" }))}\n\n`),
							);
						},
						pull(controller) {
							controller.error(new Error(`ECONNRESET ${KEY}`));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		],
		["an error frame", broken(chunk({ content: "Hel" }), vendor)],
		["a malformed frame", broken("{not json", "[DONE]")],
		["an empty body", broken()],
		["an empty reply", broken(chunk({}, "stop"), "[DONE]")],
		["a reply that never says it finished", broken(chunk({ content: "Hel" }), "[DONE]")],
		["a reply that stops short", broken(chunk({ content: "Hel" }))],
		[
			"another model",
			broken(chunk({ content: "Hi" }, null, "accounts/fireworks/models/kimi-k3"), chunk({}, "stop"), "[DONE]"),
		],
		["broken tool arguments", broken(chunk(toolCall("call_1", '{"q":"x')), chunk({}, "tool_calls"), "[DONE]")],
		["tool arguments that never came", broken(chunk(toolCall("call_1", "")), chunk({}, "tool_calls"), "[DONE]")],
		[
			"one damaged tool call among whole ones",
			broken(
				chunk({ content: "Looking." }),
				chunk(toolCall("call_1", '{"q":"x"}')),
				chunk({
					tool_calls: [
						{ index: 1, id: "call_2", type: "function", function: { name: "lookup", arguments: '{"q":' } },
					],
				}),
				chunk({}, "tool_calls"),
				"[DONE]",
			),
		],
		[
			"a tool call written as text",
			broken(
				chunk({
					content:
						'<｜DSML｜tool_calls>\n<｜DSML｜invoke name="lookup">\n<｜DSML｜parameter name="q" string="true">x</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>',
				}),
				chunk({}, "stop"),
				"[DONE]",
			),
		],
		[
			"a finish reason that quotes the request",
			broken(chunk({ content: "Hel" }, `${KEY} ${PROMPT}`), chunk({ content: "lo" }), "[DONE]"),
		],
		[
			"a native failure followed by more text",
			broken(nativeFailure({ content: "Hel" }), chunk({ content: "lo" }), chunk({}, "stop"), "[DONE]"),
		],
		["an error after the finish", broken(chunk({ content: "Hel" }), chunk({}, "error"), vendor)],
		["a tool call cut at its length", broken(chunk(toolCall("call_1", '{"q":"x"}')), chunk({}, "length"), "[DONE]")],
		[
			"a tool call after a finished answer",
			broken(
				chunk({ content: "Hi" }),
				chunk({}, "stop"),
				chunk(toolCall("call_1", '{"q":"x"}')),
				chunk({}, "tool_calls"),
				"[DONE]",
			),
		],
		[
			"another tool call after the calls had finished",
			broken(
				chunk(toolCall("call_1", '{"q":"x"}')),
				chunk({}, "tool_calls"),
				chunk({
					tool_calls: [
						{ index: 1, id: "call_2", type: "function", function: { name: "lookup", arguments: '{"q":"y"}' } },
					],
				}),
				"[DONE]",
			),
		],
		[
			"more arguments after the calls had finished",
			broken(
				chunk(toolCall("call_1", '{"q":"x"}')),
				chunk({}, "tool_calls"),
				chunk({ tool_calls: [{ index: 0, function: { arguments: " " } }] }),
				"[DONE]",
			),
		],
		["text after the finish", broken(chunk({ content: "Hi" }), chunk({}, "stop"), chunk({ content: "!" }), "[DONE]")],
		["a finish that changes", broken(chunk({ content: "Hi" }), chunk({}, "length"), chunk({}, "stop"), "[DONE]")],
		["a tool call under a plain stop", broken(chunk(toolCall("call_1", '{"q":"x"}')), chunk({}, "stop"), "[DONE]")],
		[
			"two choices",
			broken(
				{
					...chunk({}),
					choices: [
						{ index: 0, delta: { content: "Hi" }, finish_reason: null },
						{ index: 1, delta: { content: "Ho" }, finish_reason: null },
					],
				},
				chunk({}, "stop"),
				"[DONE]",
			),
		],
		[
			"a choice other than the first",
			broken(
				{ ...chunk({}), choices: [{ index: 1, delta: { content: "Hi" }, finish_reason: null }] },
				chunk({}, "stop"),
				"[DONE]",
			),
		],
		[
			"choices that are no list",
			broken(chunk({ content: "Hi" }), chunk({}, "stop"), { ...chunk({}), choices: { index: 0 } }, "[DONE]"),
		],
	];
	// Not `it.each`: it hands a callback `done` for each value a shorter row leaves out.
	for (const [name, respond, code] of cases) {
		it(`is sent once and ends once: ${name}`, async () => {
			const { message, sent, events, seen, terminal, attempts } = await attempt(
				respond,
				{},
				{ ...userContext(PROMPT), tools: TOOLS },
			);
			expect(sent).toHaveLength(1);
			expect(terminal).toHaveLength(1);
			expect(message.stopReason).toBe("error");
			expect(message.errorStatus).toBe(code);
			expect(message.content.some(block => block.type === "toolCall")).toBe(false);
			expect(attempts).toEqual([
				expect.objectContaining({ outcome: "failed", reason: expect.any(String), messageAt: message.timestamp }),
			]);
			// A tool may start on a call as it arrives, so none is shown before the reply proved whole.
			expect(events.filter(event => event.type.startsWith("toolcall"))).toEqual([]);
			for (const event of events) {
				if ("partial" in event) expect([undefined, message.errorMessage]).toContain(event.partial.errorMessage);
			}
			for (const shown of [...seen, JSON.stringify(events), JSON.stringify(message), JSON.stringify(attempts)]) {
				for (const text of [KEY, PROMPT, "overloaded", "MALFORMED"]) expect(shown).not.toContain(text);
			}
		});
	}

	it("is not repeated when no first byte ever comes", async () => {
		const { sent, message } = await attempt(
			init =>
				new Promise((_resolve, reject) => {
					init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
			{ streamFirstEventTimeoutMs: 20 },
		);
		expect(sent).toHaveLength(1);
		expect(message.stopReason).toBe("error");
	});
});

describe("what a request came to", () => {
	const counted = (usage: object, headers?: Record<string, string>): RouteFetch => {
		return () => {
			const reply = sseResponse([
				chunk({ content: "Hi" }),
				chunk({}, "stop"),
				{ ...chunk({}), choices: [], usage },
				"[DONE]",
			]);
			for (const [name, value] of Object.entries(headers ?? {})) reply.headers.set(name, value);
			return reply;
		};
	};

	it("keeps a reported zero apart from a missing count, and the body's cache count apart from the header's", async () => {
		const header = "fireworks-cached-prompt-tokens";
		const tokens = { prompt_tokens: 384, completion_tokens: 13 };
		const zero = await attempt(
			counted({ ...tokens, prompt_tokens_details: { cached_tokens: 0 } }, { [header]: "9" }),
		);
		expect(zero.attempts).toEqual([
			expect.objectContaining({
				outcome: "completed",
				served: FIREWORKS_ULTRAFAST_BASE_MODEL,
				status: 200,
				usage: { prompt: 384, cached: 0, output: 13 },
				cachedHeader: 9,
			}),
		]);
		const [missing] = (await attempt(counted(tokens))).attempts;
		expect(missing?.usage).toEqual({ prompt: 384, output: 13 });
		expect(missing?.cachedHeader).toBeUndefined();
		const [header0] = (await attempt(counted(tokens, { [header]: "0" }))).attempts;
		expect(header0?.cachedHeader).toBe(0);
		const [none] = (await attempt(answer)).attempts;
		expect(none?.usage).toBeUndefined();
	});

	it("times the first and the last output from the send", async () => {
		const frame = (event: object) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
		const { attempts } = await attempt(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						async start(controller) {
							controller.enqueue(frame(chunk({ role: "assistant", content: "" })));
							await Bun.sleep(20);
							controller.enqueue(frame(chunk({ reasoning_content: "Hm" })));
							await Bun.sleep(20);
							controller.enqueue(frame(chunk({ content: "Hi" })));
							await Bun.sleep(20);
							controller.enqueue(frame(chunk({}, "stop")));
							controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const { firstOutputMs = 0, lastOutputMs = 0, elapsedMs } = attempts[0]!;
		expect(firstOutputMs).toBeGreaterThanOrEqual(15);
		expect(lastOutputMs - firstOutputMs).toBeGreaterThanOrEqual(15);
		expect(elapsedMs - lastOutputMs).toBeGreaterThanOrEqual(15);
	});

	it("says why it failed, and keeps the counts of a failed reply that reported them", async () => {
		const usage = { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } };
		const otherTier = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-fast";
		const cases: Array<[respond: RouteFetch, ended: object, options?: SimpleStreamOptions]> = [
			[() => new Response("no", { status: 429 }), { reason: "rateLimit", status: 429 }],
			[() => new Response("no", { status: 503 }), { reason: "http", status: 503 }],
			[() => Promise.reject(new Error("ECONNRESET")), { reason: "connection" }],
			[
				() =>
					new Response(
						new ReadableStream<Uint8Array>({ pull: controller => controller.error(new Error("ECONNRESET")) }),
						{ headers: { "content-type": "text/event-stream" } },
					),
				{ reason: "connection", status: 200 },
			],
			[() => sseResponse(["{not json", "[DONE]"]), { reason: "invalidReply" }],
			[
				() => sseResponse([{ ...chunk({}, "stop"), usage }, "[DONE]"]),
				{ reason: "invalidReply", usage: { prompt: 10, cached: 0, output: 2 } },
			],
			[
				() => sseResponse([chunk(toolCall("call_1", '{"q":"x"}')), chunk({}, "length"), "[DONE]"]),
				{ reason: "length" },
			],
			[
				() => sseResponse([chunk({ content: "Hi" }, null, otherTier)]),
				{ reason: "invalidReply", served: "other-tier" },
			],
			[() => sseResponse([chunk({ content: "Hi" }, null, KEY)]), { reason: "invalidReply", served: "other" }],
			[
				() =>
					new Response(new ReadableStream<Uint8Array>({ start() {} }), {
						headers: { "content-type": "text/event-stream" },
					}),
				{ reason: "deadline" },
				{ streamFirstEventTimeoutMs: 20 },
			],
		];
		for (const [respond, ended, options] of cases) {
			const { attempts } = await attempt(respond, options, { ...userContext(PROMPT), tools: TOOLS });
			expect(attempts).toHaveLength(1);
			expect(attempts[0]).toMatchObject({ outcome: "failed", ...ended });
			expect(JSON.stringify(attempts)).not.toContain(KEY);
		}
	});

	it("is not reported for a request that never went out", async () => {
		const unsupported = await attempt(answer, { toolChoice: "required" });
		const cancelled = await attempt(answer, { signal: AbortSignal.abort() });
		expect([...unsupported.attempts, ...cancelled.attempts]).toEqual([]);

		const { fetch, sent } = wire(answer);
		const cancel = new AbortController();
		let takenBack = 0;
		for (const overrides of [
			{ readKey: () => Promise.reject(new FireworksUltraFastRefusal("The key is gone.")) },
			{
				spend: () => {
					throw new FireworksUltraFastRefusal("The key is gone.");
				},
			},
			// What hears of the spent permit may cancel the turn.
			{ spend: () => cancel.abort(), unsent: () => void takenBack++ },
		]) {
			const { value, attempts } = permit(overrides);
			await streamSimple(fireworksUltraFastModel(), userContext(PROMPT), {
				fetch,
				fireworksUltraFast: value,
				signal: cancel.signal,
			}).result();
			expect(attempts).toEqual([]);
		}
		expect(takenBack).toBe(1);
		expect(sent).toEqual([]);
	});
});

describe("a cancelled request", () => {
	it("is not sent when it was cancelled before", async () => {
		const { sent, message, terminal } = await attempt(answer, { signal: AbortSignal.abort() });
		expect(sent).toEqual([]);
		expect(message.stopReason).toBe("aborted");
		expect(terminal).toHaveLength(1);
	});

	it("is not sent when it is cancelled while the key is read", async () => {
		const { fetch, sent } = wire(answer);
		const cancel = new AbortController();
		const { value } = permit({
			readKey: async () => {
				cancel.abort();
				return KEY;
			},
		});
		const message = await streamSimple(fireworksUltraFastModel(), userContext(PROMPT), {
			fetch,
			fireworksUltraFast: value,
			signal: cancel.signal,
		}).result();
		expect(sent).toEqual([]);
		expect(message.stopReason).toBe("aborted");
	});

	it.each([
		["the owner", undefined, "Request was aborted", { outcome: "cancelled", reason: "cancelled" }],
		[
			"a deadline",
			new DOMException("late", "TimeoutError"),
			"Deadline exceeded",
			{ outcome: "failed", reason: "deadline" },
		],
	])("stops at once for %s and drops what arrives later", async (_who, reason, errorMessage, ended) => {
		const cancel = new AbortController();
		let body: ReadableStreamDefaultController<Uint8Array> | undefined;
		const frame = (event: object) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
		const { fetch, sent } = wire(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							body = controller;
							controller.enqueue(frame(chunk({ content: "Hel" })));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const { value, attempts } = permit();
		const events: AssistantMessageEvent[] = [];
		const run = streamSimple(fireworksUltraFastModel(), userContext(PROMPT), {
			fetch,
			fireworksUltraFast: value,
			signal: cancel.signal,
		});
		for await (const event of run) {
			events.push(event);
			if (event.type !== "text_delta") continue;
			cancel.abort(reason);
			try {
				body?.enqueue(frame(chunk({ content: "lo" }, "stop")));
				body?.close();
			} catch {
				// The adapter already cancelled the body: nothing later can arrive at all.
			}
		}
		const message = await run.result();
		expect(message).toMatchObject({ stopReason: "aborted", errorMessage });
		expect(events.filter(event => event.type === "done" || event.type === "error")).toHaveLength(1);
		expect(JSON.stringify(message.content)).not.toContain("Hello");
		expect(attempts).toEqual([expect.objectContaining(ended)]);
		expect(sent).toHaveLength(1);
	});
});

describe("a request that must not go out", () => {
	it("is refused without a permit, by either entry point and through any row that reaches the router", async () => {
		const { fetch, sent } = wire(answer);
		const alias = modelFixture({
			id: "cheap",
			provider: "mine",
			api: "openai-completions",
			baseUrl: "https://proxy.example/v1",
			requestModelId: FIREWORKS_ULTRAFAST_ROUTER,
		});
		const options = { fetch, apiKey: KEY };
		const { value } = permit();
		for (const message of [
			await streamSimple(fireworksUltraFastModel(), userContext(PROMPT), options).result(),
			await stream(fireworksUltraFastModel(), userContext(PROMPT), options).result(),
			await streamSimple(alias, userContext(PROMPT), { ...options, fireworksUltraFast: value }).result(),
			await stream(alias, userContext(PROMPT), options).result(),
		]) {
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toContain("Nothing was sent");
		}
		expect(sent).toEqual([]);
	});

	it("is refused when a payload hook points another Fireworks model at the router", async () => {
		const { fetch, sent } = wire(answer);
		const fast = modelFixture({
			id: "glm-5.3-fast",
			provider: "fireworks",
			api: "openai-completions",
			baseUrl: "https://api.fireworks.ai/inference/v1",
		});
		const message = await streamSimple(fast, userContext(PROMPT), {
			fetch,
			apiKey: KEY,
			onPayload: payload => ({ ...(payload as object), model: FIREWORKS_ULTRAFAST_ROUTER }),
		}).result();
		expect(message.stopReason).toBe("error");
		expect(sent).toEqual([]);
	});

	it("is refused when a payload hook changes the model, a setting or the conversation's shape", async () => {
		const changes: Array<(payload: Record<string, unknown>) => object> = [
			payload => ({ ...payload, model: FIREWORKS_ULTRAFAST_BASE_MODEL }),
			payload => ({ ...payload, service_tier: "priority" }),
			payload => ({
				...payload,
				messages: [...(payload.messages as object[]), { role: "user", content: "and more" }],
			}),
		];
		for (const change of changes) {
			const { sent, message } = await attempt(answer, {
				onPayload: payload => change(payload as Record<string, unknown>),
			});
			expect(sent).toEqual([]);
			expect(message.errorMessage).toContain("Nothing was sent");
		}
	});

	it("is refused with the permit's own reason when the selection ended meanwhile", async () => {
		const { fetch, sent } = wire(answer);
		for (const gone of [
			permit({ readKey: () => Promise.reject(new FireworksUltraFastRefusal("The key is gone.")) }),
			permit({
				spend: () => {
					throw new FireworksUltraFastRefusal("The key is gone.");
				},
			}),
		]) {
			const message = await streamSimple(fireworksUltraFastModel(), userContext(PROMPT), {
				fetch,
				fireworksUltraFast: gone.value,
			}).result();
			expect(message).toMatchObject({ stopReason: "error", errorMessage: "The key is gone." });
		}
		expect(sent).toEqual([]);
	});

	it("is refused rather than sent with a forced tool choice or an oversized budget", async () => {
		const context: Context = { ...userContext(PROMPT), tools: TOOLS };
		const asked: Array<[options: SimpleStreamOptions, context: Context]> = [
			[{ toolChoice: "required" }, context],
			[{ toolChoice: "any" }, context],
			[{ toolChoice: { type: "function", name: "lookup" } }, context],
			[{ maxTokens: 64_001 }, context],
			[{ estimatedPromptTokens: 1_000_000 }, context],
			[{ estimatedPromptTokens: 1_048_000, maxTokens: 1_000 }, context],
			[{}, { ...userContext(PROMPT), markupDefused: true }],
		];
		for (const [options, request] of asked) {
			const { sent, message, terminal } = await attempt(answer, options, request);
			expect(sent).toEqual([]);
			expect(terminal).toHaveLength(1);
			expect(message.errorMessage).toContain("Nothing was sent");
		}
		const fits = await attempt(answer, { estimatedPromptTokens: 1_047_000, maxTokens: 1_000 }, context);
		expect(fits.sent).toHaveLength(1);
	});

	it("sends user and tool-returned images unchanged", async () => {
		const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		const histories: Array<Context["messages"]> = [
			[{ role: "user", content: [image], timestamp: 0 }],
			[
				...userContext(PROMPT).messages,
				assistantMessage([{ type: "toolCall", id: "call_1", name: "lookup", arguments: { q: "x" } }], {
					provider: "fireworks",
					model: "deepseek-v4.1-flash-1214-ultrafast",
				}),
				toolResult("call_1", "Read image", {
					toolName: "lookup",
					content: [image],
				}),
			],
		];
		for (const messages of histories) {
			const { sent, message } = await attempt(answer, {}, { messages });
			expect(message.stopReason).toBe("stop");
			expect(sent).toHaveLength(1);
			expect(JSON.stringify(sent[0]?.body)).toContain("data:image/png;base64,aGk=");
		}
	});
});

it("leaves other models a tool call whose host reports a plain stop", async () => {
	const { fetch } = wire(() =>
		sseResponse([chunk(toolCall("call_1", '{"q":"x"}'), null, "whatever"), chunk({}, "stop", "whatever"), "[DONE]"]),
	);
	const row = modelFixture({
		id: "glm-5.3-fast",
		provider: "fireworks",
		api: "openai-completions",
		baseUrl: "https://api.fireworks.ai/inference/v1",
	});
	const context: Context = { ...userContext(PROMPT), tools: TOOLS };
	const message = await streamSimple(row, context, { fetch, apiKey: "fw_plan" }).result();
	expect(message.stopReason).toBe("toolUse");
});

it("reports the fixed timeout sentence on a local StreamTimeoutError after HTTP 200", async () => {
	const { message, sent, attempts } = await attempt(() =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: "Hel" }))}\n\n`));
					controller.error(new AIError.StreamTimeoutError("local stall"));
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		),
	);
	expect(sent).toHaveLength(1);
	expect(message.stopReason).toBe("error");
	expect(message.errorMessage).toBe("Fireworks Ultra-fast did not finish before the deadline. Nothing was retried.");
	expect(AIError.classify(new Error(message.errorMessage!), "openai-completions")).toBe(0);
	expect(attempts).toEqual([expect.objectContaining({ outcome: "failed", reason: "deadline", status: 200 })]);
});

it("leaves the other Fireworks models and Fireworks Nexus as they were", async () => {
	const { fetch, sent } = wire(() =>
		sseResponse([chunk({ content: "Hi" }, null, "whatever"), chunk({}, "stop", "whatever"), "[DONE]"]),
	);
	const rows = [
		modelFixture({
			id: "glm-5.3-fast",
			provider: "fireworks",
			api: "openai-completions",
			baseUrl: "https://api.fireworks.ai/inference/v1",
		}),
		modelFixture({
			id: "deepseek-v4.1-flash-1214-ultrafast",
			provider: "fireworks-nexus",
			api: "openai-completions",
			baseUrl: "https://api.fireworks.ai/inference/v1",
		}),
	];
	for (const row of rows) {
		const message = await streamSimple(row, userContext(PROMPT), { fetch, apiKey: "fw_plan" }).result();
		expect(message.stopReason).toBe("stop");
	}
	expect(sent.map(({ init }) => new Headers(init.headers).get("authorization"))).toEqual([
		"Bearer fw_plan",
		"Bearer fw_plan",
	]);
});
