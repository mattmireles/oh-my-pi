/**
 * The only sender for the pinned Fireworks Ultra-fast route (`@oh-my-pi/pi-catalog/fireworks-ultrafast`).
 *
 * The route bills per token to one stored login key once selected in a chat, so it is refused by default:
 * `stream`, `streamSimple` and the chat-completions adapter send nothing to it without a
 * {@link FireworksUltraFastPermit}. Main-session requests (including compaction) receive a permit; unpermitted
 * callers (subagent, title, cache warmer, advisor, extension) are refused. A permit is good for one request.
 * The shared adapter still builds the payload and parses the reply; this module owns the single send, the key
 * that signs it and the single outcome.
 *
 * Failures are fixed sentences: a vendor error can repeat the prompt or the key. They also must not match
 * the retry classifiers in `./error/flags`, which would otherwise read a transient failure into them.
 */
import {
	FIREWORKS_ULTRAFAST_BASE_MODEL,
	FIREWORKS_ULTRAFAST_RATE_VERSION,
	FIREWORKS_ULTRAFAST_ROUTER,
	FIREWORKS_ULTRAFAST_URL,
	fireworksUltraFastModel,
	isFireworksUltraFastWireId,
} from "@oh-my-pi/pi-catalog/fireworks-ultrafast";
import { isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "./error";
import { createInitialAssistantMessage } from "./providers/assistant-stream";
import { withInferenceUserAgent } from "./providers/inference-headers";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	SimpleStreamOptions,
	SingleAttempt,
} from "./types";
import { hasVisibleAssistantContent } from "./utils/empty-completion-retry";
import { AssistantMessageEventStream } from "./utils/event-stream";

/** Leave to send one request on the pinned route; selecting the route issues it per request. */
export interface FireworksUltraFastPermit {
	/**
	 * Reads the confirmed key from the credential store again. Called once, right before the send.
	 * Rejects with {@link FireworksUltraFastRefusal} when the confirmation, the input or the key no longer stands.
	 */
	readKey(): Promise<string>;
	/** The last look, in the same tick as the send; throws {@link FireworksUltraFastRefusal}. Uses the permit up. */
	spend(): void;
	/** The request stayed here after all: the caller cancelled while {@link spend} ran. Nothing else is reported for it. */
	unsent(): void;
	/** What the request that went out came to: once, whatever happened, before anyone reads the reply's end. */
	ended(attempt: FireworksUltraFastAttempt): void;
}

/**
 * What one request that went out came to. Numbers and fixed words only: it is kept and shown where a vendor's
 * text must not go. What Fireworks did not report is absent, never zero.
 */
export interface FireworksUltraFastAttempt {
	/**
	 * The model id the reply named: one of the two known ids as sent, `other-tier` for another router of the same
	 * weights, `mixed` when frames disagreed. The base model's id says nothing about the tier.
	 */
	served?:
		| typeof FIREWORKS_ULTRAFAST_ROUTER
		| typeof FIREWORKS_ULTRAFAST_BASE_MODEL
		| "other-tier"
		| "other"
		| "mixed";
	outcome: "completed" | "failed" | "cancelled";
	reason?: "rateLimit" | "http" | "connection" | "invalidReply" | "deadline" | "cancelled" | "length";
	/** The HTTP status Fireworks answered with. */
	status?: number;
	/** Milliseconds from the send on the monotonic clock. */
	firstOutputMs?: number;
	lastOutputMs?: number;
	elapsedMs: number;
	/** Token counts as the reply's body reported them; `prompt` includes `cached`. */
	usage?: { prompt?: number; cached?: number; cacheWrite?: number; output?: number };
	/** Cached prompt tokens as the response header reported them. */
	cachedHeader?: number;
	/** The prices in force; see `FIREWORKS_ULTRAFAST_RATE_VERSION`. */
	rates: string;
	/** Timestamp of the assistant message the request produced. */
	messageAt: number;
}

/** Why nothing was sent. The message is shown to the owner. */
export class FireworksUltraFastRefusal extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FireworksUltraFastRefusal";
	}
}

const NOT_CONFIRMED =
	"Fireworks Ultra-fast requires selecting the model in this chat before sending. Nothing was sent.";
const TEXT_ONLY =
	"Fireworks Ultra-fast takes text only, and this chat holds an image, a video or a recording. Nothing was sent. Pick another model or start a new chat.";
const TOO_LONG =
	"This chat and its reply do not fit Fireworks Ultra-fast. Nothing was sent. Pick another model or start a new chat.";
const CHANGED_REQUEST = "Something changed the Fireworks Ultra-fast request before it was sent. Nothing was sent.";
const UNSUPPORTED = "Fireworks Ultra-fast does not support one of this request's settings. Nothing was sent.";
const UNREACHABLE = "Fireworks could not be reached, or dropped the request. It was not sent again.";
const TIMED_OUT = "Fireworks Ultra-fast did not finish before the deadline. Nothing was retried.";
const BROKEN_REPLY = "Fireworks sent an incomplete or unusable reply. The request was not sent again.";
const CANCELLED = "Request was aborted";
const DEADLINE = "Deadline exceeded";

function httpFailure(status: number): string {
	const reason =
		status === 401 || status === 403
			? "refused the key"
			: status === 402
				? "refused the request for billing reasons"
				: status === 429
					? "is limiting this account"
					: status === 400 || status === 413 || status === 422
						? "refused the request. The chat may be too long for this model"
						: status >= 500
							? "failed to answer"
							: "refused the request";
	return `Fireworks ${reason} (HTTP ${status}). The request was not sent again.`;
}

const permittedFetches = new WeakSet<FetchImpl>();

/**
 * The chat-completions adapter's last check on a finished payload: a request naming the pinned router, by
 * whatever row, alias or payload hook, goes out only through {@link streamFireworksUltraFast}'s own fetch,
 * and that fetch carries nothing else.
 */
export function assertFireworksUltraFastPayload(
	model: Pick<Model, "provider">,
	params: { model?: unknown },
	fetch: FetchImpl | undefined,
): void {
	if (fetch !== undefined && permittedFetches.has(fetch)) {
		if (params.model !== FIREWORKS_ULTRAFAST_ROUTER) throw new FireworksUltraFastRefusal(CHANGED_REQUEST);
	} else if (model.provider !== "fireworks-nexus" && isFireworksUltraFastWireId(params.model)) {
		throw new FireworksUltraFastRefusal(NOT_CONFIRMED);
	}
}

/** Headers the adapter may add. Anything else, a second credential included, stays off the wire. */
const FORWARDED_HEADERS = ["content-type", "accept", "x-session-id"];

/**
 * What a payload hook must leave alone: every parameter, and each message, tool and tool call in its place.
 * It may still redact text.
 */
function payloadShape(payload: unknown): string {
	if (!isRecord(payload)) return "";
	const { messages, tools, ...parameters } = payload;
	return JSON.stringify([
		Object.entries(parameters).sort(([left], [right]) => (left < right ? -1 : 1)),
		Array.isArray(tools)
			? tools.map(tool => (isRecord(tool) && isRecord(tool.function) ? tool.function.name : null))
			: null,
		Array.isArray(messages)
			? messages.map(message =>
					isRecord(message)
						? [
								message.role,
								message.tool_call_id ?? null,
								"reasoning_content" in message,
								Array.isArray(message.tool_calls)
									? message.tool_calls.map(call => (isRecord(call) ? call.id : null))
									: null,
							]
						: null,
				)
			: null,
	]);
}

function isTextOnly(context: Context): boolean {
	return context.messages.every(
		message =>
			typeof message.content === "string" ||
			message.content.every(block => block.type !== "image" && block.type !== "audio" && block.type !== "video"),
	);
}

/**
 * Why the request cannot go out as asked, or undefined. The shared adapter would quietly send something else: a
 * placeholder for media, `auto` for a forced tool, its own ceiling for a larger output budget, another effort.
 */
function unsupportedReason(
	model: Model<"openai-completions">,
	context: Context,
	options: SimpleStreamOptions,
): string | undefined {
	if (!isTextOnly(context)) return TEXT_ONLY;
	const { maxTokens, reasoning, toolChoice } = options;
	if (
		// An in-band dialect moved the tools into the prompt, and would read calls out of the reply's text.
		context.markupDefused ||
		(toolChoice !== undefined && toolChoice !== "auto" && toolChoice !== "none") ||
		// No effort is Fireworks' own default; "off" is another setting, and unproven.
		(reasoning !== undefined && !model.thinking?.efforts.includes(reasoning)) ||
		options.disableReasoning ||
		options.forceReasoningOff ||
		(maxTokens !== undefined && model.maxTokens !== null && maxTokens > model.maxTokens)
	) {
		return UNSUPPORTED;
	}
	const needed = (options.estimatedPromptTokens ?? 0) + (maxTokens ?? model.maxTokens ?? 0);
	return model.contextWindow !== null && needed > model.contextWindow ? TOO_LONG : undefined;
}

/** Whether a finished reply cannot be used. The adapter has already failed one with damaged tool arguments. */
function isUnusable(message: AssistantMessage): boolean {
	const calls = message.content.filter(block => block.type === "toolCall");
	if (message.stopReason === "length") return calls.length > 0;
	if (message.stopReason === "stop") return !hasVisibleAssistantContent(message);
	if (message.stopReason !== "toolUse" || calls.length === 0) return true;
	const ids = new Set<string>();
	for (const { id, name } of calls) {
		if (!id || !name || ids.has(id)) return true;
		ids.add(id);
	}
	return false;
}

const ROUTER_FAMILY = "accounts/fireworks/routers/deepseek-v4p1-flash-1214";

function servedId(model: string): NonNullable<FireworksUltraFastAttempt["served"]> {
	if (model === FIREWORKS_ULTRAFAST_ROUTER || model === FIREWORKS_ULTRAFAST_BASE_MODEL) return model;
	return model === ROUTER_FAMILY || model.startsWith(`${ROUTER_FAMILY}-`) ? "other-tier" : "other";
}

function tokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Measures one request from its send on. Reads what the reply reported itself: the message's usage has zeros for gaps. */
class AttemptMeter {
	readonly #startedAt = performance.now();
	#served: FireworksUltraFastAttempt["served"];
	#firstOutputMs: number | undefined;
	#lastOutputMs: number | undefined;
	#usage: FireworksUltraFastAttempt["usage"];
	#cachedHeader: number | undefined;

	#elapsed(): number {
		return Math.round(performance.now() - this.#startedAt);
	}

	answered(headers: Headers): void {
		const cached = headers.get("fireworks-cached-prompt-tokens");
		if (cached !== null && /^\d+$/.test(cached)) this.#cachedHeader = tokenCount(Number(cached));
	}

	observe(frame: unknown): void {
		if (!isRecord(frame)) return;
		if (typeof frame.model === "string" && frame.model) {
			const served = servedId(frame.model);
			this.#served = this.#served === undefined || this.#served === served ? served : "mixed";
		}
		const choice: unknown = Array.isArray(frame.choices) ? frame.choices[0] : undefined;
		const usage = isRecord(frame.usage) ? frame.usage : isRecord(choice) ? choice.usage : undefined;
		if (isRecord(usage)) {
			const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
			const last = this.#usage;
			this.#usage = {
				prompt: tokenCount(usage.prompt_tokens) ?? last?.prompt,
				cached: tokenCount(details.cached_tokens) ?? tokenCount(usage.cached_tokens) ?? last?.cached,
				cacheWrite: tokenCount(details.cache_write_tokens) ?? last?.cacheWrite,
				output: tokenCount(usage.completion_tokens) ?? last?.output,
			};
		}
		const delta = isRecord(choice) ? choice.delta : undefined;
		if (!isRecord(delta)) return;
		const { content, reasoning_content: reasoning, tool_calls: calls } = delta;
		if (
			(typeof content === "string" && content !== "") ||
			(typeof reasoning === "string" && reasoning !== "") ||
			(Array.isArray(calls) && calls.length > 0)
		) {
			this.#lastOutputMs = this.#elapsed();
			this.#firstOutputMs ??= this.#lastOutputMs;
		}
	}

	attempt(
		end: Pick<FireworksUltraFastAttempt, "outcome" | "reason" | "status" | "messageAt">,
	): FireworksUltraFastAttempt {
		return {
			...end,
			served: this.#served,
			firstOutputMs: this.#firstOutputMs,
			lastOutputMs: this.#lastOutputMs,
			elapsedMs: this.#elapsed(),
			usage: this.#usage,
			cachedHeader: this.#cachedHeader,
			rates: FIREWORKS_ULTRAFAST_RATE_VERSION,
		};
	}
}

/**
 * Sends one request on the pinned route and ends with exactly one `done` or `error`. `dispatch` runs the
 * shared chat-completions adapter with the options it is given. Nothing is sent when the permit is missing,
 * stale or used, when the caller already cancelled, or when the request cannot go out unchanged.
 */
export function streamFireworksUltraFast(
	context: Context,
	options: SimpleStreamOptions | undefined,
	dispatch: (
		model: Model<"openai-completions">,
		options: SimpleStreamOptions,
		singleAttempt: SingleAttempt,
	) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const outer = new AssistantMessageEventStream();
	const model = fireworksUltraFastModel();
	const permit = options?.fireworksUltraFast;
	const caller = options?.signal;
	const stop = new AbortController();
	let latest = createInitialAssistantMessage(model.api, model.provider, model.id);
	let answeredStatus: number | undefined;

	let meter: AttemptMeter | undefined;
	let stoppedBy: unknown;
	/** Reports the request that went out, if one did. The first end is the one that counts. */
	const settle = (
		outcome: FireworksUltraFastAttempt["outcome"],
		reason: FireworksUltraFastAttempt["reason"],
		message: AssistantMessage,
	): void => {
		const attempt = meter?.attempt({ outcome, reason, status: answeredStatus, messageAt: message.timestamp });
		meter = undefined;
		if (attempt) permit?.ended(attempt);
	};
	const failedReason = (): FireworksUltraFastAttempt["reason"] => {
		if (answeredStatus !== undefined && answeredStatus !== 200) return answeredStatus === 429 ? "rateLimit" : "http";
		if (stoppedBy instanceof AIError.StreamTimeoutError) return "deadline";
		if (answeredStatus === undefined) return "connection";
		if (latest.stopReason === "length") return "length";
		// The reply came whole and is unusable, or was judged broken; anything else is the socket's doing.
		return stoppedBy === undefined ||
			stoppedBy instanceof AIError.ProviderResponseError ||
			stoppedBy instanceof AIError.ProviderHttpError ||
			stoppedBy instanceof SyntaxError
			? "invalidReply"
			: "connection";
	};

	const fail = (errorMessage: string, stopReason: "error" | "aborted" = "error", errorStatus?: number): void => {
		if (stopReason === "error") settle("failed", failedReason(), latest);
		else if (errorMessage === DEADLINE) settle("failed", "deadline", latest);
		else settle("cancelled", "cancelled", latest);
		// Fields are copied one by one: provider diagnostics and retry hints stay behind. A call the reply never
		// finished must not reach the transcript, where a later step could run it.
		outer.push({
			type: "error",
			reason: stopReason,
			error: {
				role: "assistant",
				content: latest.content.filter(block => block.type !== "toolCall"),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: latest.usage,
				stopReason,
				errorMessage,
				...(errorStatus === undefined ? {} : { errorStatus }),
				...(latest.responseId === undefined ? {} : { responseId: latest.responseId }),
				...(latest.duration === undefined ? {} : { duration: latest.duration }),
				...(latest.ttft === undefined ? {} : { ttft: latest.ttft }),
				timestamp: latest.timestamp,
			},
		});
		stop.abort();
	};

	if (caller?.aborted) {
		fail(caller.reason?.name === "TimeoutError" ? DEADLINE : CANCELLED, "aborted");
		return outer;
	}
	if (!options || !permit) {
		fail(NOT_CONFIRMED);
		return outer;
	}
	const unsupported = unsupportedReason(model, context, options);
	if (unsupported !== undefined) {
		fail(unsupported);
		return outer;
	}

	const onAbort = (): void => fail(caller?.reason?.name === "TimeoutError" ? DEADLINE : CANCELLED, "aborted");
	caller?.addEventListener("abort", onAbort, { once: true });

	let attempted = false;
	let refusal: string | undefined;
	const send = options.fetch ?? globalThis.fetch;
	const fetchOnce: FetchImpl = async (input, init) => {
		try {
			if (attempted) throw new FireworksUltraFastRefusal(UNREACHABLE);
			attempted = true;
			const url = input instanceof Request ? input.url : String(input);
			const body = init?.body;
			if (url !== FIREWORKS_ULTRAFAST_URL || init?.method !== "POST" || typeof body !== "string") {
				throw new FireworksUltraFastRefusal(CHANGED_REQUEST);
			}
			const given = new Headers(init.headers);
			const headers: Record<string, string> = {};
			for (const name of FORWARDED_HEADERS) {
				const value = given.get(name);
				if (value !== null) headers[name] = value;
			}
			const key = await permit.readKey();
			stop.signal.throwIfAborted();
			init.signal?.throwIfAborted();
			headers.authorization = `Bearer ${key}`;
			// On a pooled socket the runtime may silently send again when the peer had closed it.
			headers.connection = "close";
			const sealed = withInferenceUserAgent(url, {
				method: "POST",
				headers,
				body,
				signal: init.signal,
				redirect: "manual",
				keepalive: false,
				// Bun: no proxy from the environment, and no fixed cap on a slow first byte (the adapter's watchdogs own that).
				proxy: false,
				timeout: false,
			} as unknown as RequestInit);
			permit.spend();
			if (stop.signal.aborted) permit.unsent();
			stop.signal.throwIfAborted();
			const sent = new AttemptMeter();
			meter = sent;
			const response = await send(url, sealed);
			answeredStatus = response.status;
			sent.answered(response.headers);
			return response;
		} catch (error) {
			if (error instanceof FireworksUltraFastRefusal) refusal ??= error.message;
			throw error;
		}
	};
	permittedFetches.add(fetchOnce);

	const onPayload = options.onPayload;
	const request: SimpleStreamOptions = {
		reasoning: options.reasoning,
		disableReasoning: options.disableReasoning,
		forceReasoningOff: options.forceReasoningOff,
		pinReasoningEffort: true,
		temperature: options.temperature,
		topP: options.topP,
		topK: options.topK,
		minP: options.minP,
		presencePenalty: options.presencePenalty,
		repetitionPenalty: options.repetitionPenalty,
		frequencyPenalty: options.frequencyPenalty,
		stopSequences: options.stopSequences,
		maxTokens: options.maxTokens,
		toolChoice: options.toolChoice,
		// Text that looks like a call never becomes one.
		textToolCalls: false,
		sessionId: options.sessionId,
		cacheRetention: options.cacheRetention,
		streamFirstEventTimeoutMs: options.streamFirstEventTimeoutMs,
		streamIdleTimeoutMs: options.streamIdleTimeoutMs,
		maxInFlightRequests: options.maxInFlightRequests,
		beforeDispatch: options.beforeDispatch,
		onResponse: options.onResponse,
		maxHttpAttempts: 1,
		signal: stop.signal,
		fetch: fetchOnce,
		// The adapter wants a key up front; the real one is read inside `fetchOnce` and never leaves it.
		apiKey: "fireworks-ultrafast",
		onPayload: onPayload
			? async (payload, target, signal) => {
					const before = payloadShape(payload);
					const replaced = await onPayload(payload, target, signal);
					if (payloadShape(replaced ?? payload) !== before) {
						refusal = CHANGED_REQUEST;
						throw new FireworksUltraFastRefusal(CHANGED_REQUEST);
					}
					return replaced;
				}
			: undefined,
	};

	/** What to say about a failure now. Only a status Fireworks really answered with is named. */
	const failure = (): { message: string; status?: number } => {
		if (refusal !== undefined) return { message: refusal };
		if (!attempted) return { message: UNSUPPORTED };
		if (stoppedBy instanceof AIError.StreamTimeoutError) return { message: TIMED_OUT };
		if (answeredStatus === undefined) return { message: UNREACHABLE };
		if (answeredStatus === 200) return { message: BROKEN_REPLY };
		return { message: httpFailure(answeredStatus), status: answeredStatus };
	};

	void (async () => {
		// A tool may start working on a call that is still arriving, so everything from the first call on waits
		// until the whole reply is known to be good.
		let held: AssistantMessageEvent[] | undefined;
		try {
			const inner = dispatch(model, request, {
				servedModels: [FIREWORKS_ULTRAFAST_ROUTER, FIREWORKS_ULTRAFAST_BASE_MODEL],
				failure,
				observe: frame => meter?.observe(frame),
				stopped: cause => {
					stoppedBy = cause;
				},
			});
			for await (const event of inner) {
				if (outer.done) return;
				if (event.type === "error") {
					latest = event.error;
					break;
				}
				if (event.type === "done") {
					latest = event.message;
					if (isUnusable(event.message)) break;
					settle("completed", event.message.stopReason === "length" ? "length" : undefined, event.message);
					for (const waiting of held ?? []) outer.push(waiting);
					outer.push(event);
					return;
				}
				latest = event.partial;
				if (event.type === "toolcall_start") held ??= [];
				if (held) held.push(event);
				else outer.push(event);
			}
		} catch {
			// Said below, like every other failure.
		} finally {
			caller?.removeEventListener("abort", onAbort);
		}
		const { message, status } = failure();
		fail(message, "error", status);
	})();
	return outer;
}
