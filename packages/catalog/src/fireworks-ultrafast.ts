/**
 * DeepSeek V4.1 Flash 1214 on Fireworks' Ultra-fast router: one pinned route that bills per token and
 * is selected explicitly in a chat model picker.
 *
 * It is deliberately absent from `models.json`, the KDL roster and `ModelRegistry.getAvailable()`:
 * every automatic choice (roles, defaults, cycling, retry fallbacks, subagents, helper requests) picks
 * from those. The row lives here, in code, so neither discovery nor `models.yml` can move its origin,
 * headers, price or wire id.
 *
 * Callers: pi-ai's `fireworks-ultrafast.ts` (the only sender) and coding-agent's
 * `session/fireworks-ultrafast.ts` (live key lookup, single-attempt permits, and usage journal).
 */
import { buildModel } from "./build";
import { Effort } from "./effort";
import { toFireworksPublicModelId } from "./fireworks-model-id";
import { modelMatchesHost } from "./hosts";
import type { Api, Model } from "./types";

export const FIREWORKS_ULTRAFAST_PROVIDER = "fireworks";
/** The OMP selector. It is never sent upstream. */
export const FIREWORKS_ULTRAFAST_MODEL_ID = "deepseek-v4.1-flash-1214-ultrafast";
/** The only model id a request may carry. */
export const FIREWORKS_ULTRAFAST_ROUTER = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
/** The id Fireworks usually answers with. It names the weights and says nothing about the serving tier. */
export const FIREWORKS_ULTRAFAST_BASE_MODEL = "accounts/fireworks/models/deepseek-v4p1-flash-1214";
export const FIREWORKS_ULTRAFAST_BASE_URL = "https://api.fireworks.ai/inference/v1";
export const FIREWORKS_ULTRAFAST_URL = `${FIREWORKS_ULTRAFAST_BASE_URL}/chat/completions`;

/** Names the prices in the row below; a new price takes a new version, so older requests keep theirs. */
export const FIREWORKS_ULTRAFAST_RATE_VERSION = "2026-12-23";

let route: Model<"openai-completions"> | undefined;

/** The canonical row. Shared; callers must not mutate it. */
export function fireworksUltraFastModel(): Model<"openai-completions"> {
	route ??= buildModel<"openai-completions">({
		id: FIREWORKS_ULTRAFAST_MODEL_ID,
		requestModelId: FIREWORKS_ULTRAFAST_ROUTER,
		name: "DeepSeek V4.1 Flash 1214 Ultra-fast",
		api: "openai-completions",
		provider: FIREWORKS_ULTRAFAST_PROVIDER,
		baseUrl: FIREWORKS_ULTRAFAST_BASE_URL,
		reasoning: true,
		// DeepSeek V4.1's declared ladder on Fireworks: low, high, and max (medium/xhigh map to high).
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max] },
		// The 1214 model accepts image input on Fireworks.
		input: ["text", "image"],
		// USD per million tokens, Fireworks preview prices of 2026-12-23. Cache writes are not billed apart.
		cost: { input: 0.375, output: 1.5, cacheRead: 0.0075, cacheWrite: 0 },
		contextWindow: 1_048_576,
		// Fireworks publishes no output limit for this router; this is the most the shared transport ever asks for.
		maxTokens: 64_000,
		compat: {
			wireModelIdMode: "raw",
			// Fireworks' default silently lowers max_tokens to fit the window.
			extraBody: { context_length_exceeded_behavior: "error" },
			// "Off" must not quietly become the lowest paid effort.
			reasoningDisableMode: "none-effort",
			// The DeepSeek defaults switch reasoning off for a request that carries a tool choice.
			supportsForcedToolChoice: false,
			disableReasoningOnForcedToolChoice: false,
			disableReasoningOnToolChoice: false,
			supportsStrictMode: false,
			toolStrictMode: "none",
		},
	});
	return route;
}

/** Whether `provider`/`modelId` is the pinned selector. */
export function isFireworksUltraFastSelector(provider: string | undefined, modelId: string | undefined): boolean {
	return provider === FIREWORKS_ULTRAFAST_PROVIDER && modelId === FIREWORKS_ULTRAFAST_MODEL_ID;
}

/** Whether `model` is the pinned route itself. */
export function isFireworksUltraFastRoute(model: Pick<Model<Api>, "provider" | "id"> | null | undefined): boolean {
	return model != null && isFireworksUltraFastSelector(model.provider, model.id);
}

/** Whether a wire model id names the pinned router, however its version is spelled. */
export function isFireworksUltraFastWireId(wireId: unknown): boolean {
	return (
		typeof wireId === "string" &&
		wireId.startsWith("accounts/fireworks/") &&
		toFireworksPublicModelId(wireId) === FIREWORKS_ULTRAFAST_MODEL_ID
	);
}

/**
 * Whether requests to `model` would reach the pinned router: the route itself, or a custom, renamed or
 * discovered row pointing at it. Fireworks Nexus is a separate plan with its own login and is not one.
 */
export function reachesFireworksUltraFast(
	model: Pick<Model<Api>, "provider" | "id" | "requestModelId" | "baseUrl" | "thinking">,
): boolean {
	if (model.provider === "fireworks-nexus") return false;
	if (isFireworksUltraFastRoute(model)) return true;
	const routed = model.thinking?.effortRouting;
	for (const id of [model.id, model.requestModelId, ...(routed ? Object.values(routed) : [])]) {
		// Checked first: registries ask this of every row.
		if (!id?.endsWith("flash-1214-ultrafast")) continue;
		if (isFireworksUltraFastWireId(id)) return true;
		if (modelMatchesHost(model, "fireworks") && toFireworksPublicModelId(id) === FIREWORKS_ULTRAFAST_MODEL_ID) {
			return true;
		}
	}
	return false;
}
