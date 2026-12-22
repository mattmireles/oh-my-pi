import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import type { Api } from "../types";
import { callerAbortReason } from "./abort";
import type { AbortSourceTracker } from "../utils/abort";
import {
	type CapturedHttpErrorResponse,
	type RawHttpRequestDump,
	stripRawHttpRequestDiagnostics,
} from "../utils/http-inspector";
import {
	getHeadersFromError,
	getRetryAfterMsFromHeaders,
	getShouldRetryFromHeaders,
	stripRetryAfterHint,
} from "../utils/retry-after";
import { addFlag, classify, classifyMessage, Flag, is, status } from "./flags";
import { formatMessage } from "./format";
import {
	calculateRateLimitBackoffMs,
	isModelScopedLimit,
	isModelScopedLimitText,
	isUsageLimitOutcome,
	rejectionKind,
	type ProviderRejectionKind,
} from "./rate-limit";

/**
 * Redacted facts from one physical refusal before request acceptance. The HTTP transport attaches it
 * from a non-2xx response; a provider that encodes refusals inside its own transport (Cursor's Connect
 * end-stream) attaches it from that provider-typed error. Never derived from task text or a transcript.
 */
export interface ProviderRejection {
	kind: ProviderRejectionKind;
	modelScoped: boolean;
	retryAfterMs: number;
	providerTimed: boolean;
}

const PROVIDER_REJECTION_FIELD = Symbol("providerRejection");

/**
 * Attach trusted refusal proof without adding it to JSON or transcripts. An enumerable symbol
 * survives message snapshot spreads while JSON.stringify ignores symbol properties.
 */
export function markProviderRejection<E extends object>(target: E, proof: ProviderRejection): E {
	Object.defineProperty(target, PROVIDER_REJECTION_FIELD, {
		value: proof,
		enumerable: true,
		configurable: true,
	});
	return target;
}

/** Read the trusted refusal proof attached by a provider or by {@link applyFinalizeResult}. */
export function providerRejectionOf(target: unknown): ProviderRejection | undefined {
	if (typeof target !== "object" || target === null || !(PROVIDER_REJECTION_FIELD in target)) return;
	const proof = (target as Record<PropertyKey, unknown>)[PROVIDER_REJECTION_FIELD];
	if (typeof proof !== "object" || proof === null) return;
	const record = proof as Record<string, unknown>;
	const kind = record.kind;
	if (kind !== "rate-limited" && kind !== "quota-exhausted" && kind !== "model-unavailable") return;
	if (
		typeof record.modelScoped !== "boolean" ||
		typeof record.providerTimed !== "boolean" ||
		typeof record.retryAfterMs !== "number" ||
		!Number.isFinite(record.retryAfterMs) ||
		record.retryAfterMs < 0
	)
		return;
	return {
		kind,
		modelScoped: record.modelScoped,
		retryAfterMs: record.retryAfterMs,
		providerTimed: record.providerTimed,
	};
}

// A refusal envelope should be small and complete at receipt. A long body or missing EOF is not proof.
const MAX_DENIAL_BYTES = 16 * 1024;
const DENIAL_READ_TIMEOUT_MS = 500;

/** Consumes a terminal HTTP denial before SDK conversion. Never use a partial or cancelled body as proof. */
export async function providerRejection(
	response: Response,
	signal?: AbortSignal,
): Promise<ProviderRejection | undefined> {
	if (
		signal?.aborted ||
		response.ok ||
		response.redirected ||
		![404, 429, 503, 529].includes(response.status) ||
		response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
	)
		return;
	const length = response.headers.get("content-length");
	if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_DENIAL_BYTES)) {
		void response.body?.cancel().catch(() => {});
		return;
	}
	const deadline = AbortSignal.timeout(DENIAL_READ_TIMEOUT_MS);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	let body: unknown;
	try {
		const read = await readBoundedBody(response, MAX_DENIAL_BYTES, { signal: stop });
		if (
			!read ||
			read.truncated ||
			stop.aborted ||
			(length !== null && !response.headers.has("content-encoding") && Number(length) !== read.bytes.byteLength)
		)
			return;
		body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
	} catch {
		// Transport failure, invalid UTF-8/JSON, or cancellation. The request stays terminal.
		return;
	}
	const kind = rejectionKind(response.status, body);
	if (!kind) return;
	const { error } = body as {
		error: { message: string; scope?: string; resets_in_seconds?: number; resets_at?: number };
	};
	const hint =
		getRetryAfterMsFromHeaders(response.headers) ??
		(typeof error.resets_in_seconds === "number"
			? error.resets_in_seconds * 1000
			: typeof error.resets_at === "number"
				? error.resets_at * 1000 - Date.now()
				: undefined);
	const timed = hint !== undefined && hint > 0 && Number.isSafeInteger(Math.ceil(hint) + Date.now());
	return {
		kind,
		modelScoped: kind === "model-unavailable" || error.scope === "model" || isModelScopedLimitText(error.message),
		providerTimed: timed,
		retryAfterMs: timed
			? hint
			: calculateRateLimitBackoffMs(kind === "quota-exhausted" ? "QUOTA_EXHAUSTED" : "RATE_LIMIT_EXCEEDED"),
	};
}

/** Context a provider catch block hands to {@link finalize}. */
export interface FinalizeOptions {
	/** Wire API, for api-specific text classification (e.g. stale-responses items). */
	api?: Api;
	/** Provider id; forwarded to the message formatter for copilot rewrites. */
	provider?: string;
	/** Requested model id; paired with provider for model-entitlement classification. */
	model?: string;
	/** Caller signal, for providers that don't run an abort tracker. */
	signal?: AbortSignal;
	/** Abort tracker, preferred over `signal`: distinguishes caller vs. local aborts. */
	abortTracker?: AbortSourceTracker;
	/** Raw request, dumped into the message for 400-class failures. */
	rawRequestDump?: RawHttpRequestDump;
	/** Captured non-2xx response body, used for status fallback and message detail. */
	capturedErrorResponse?: CapturedHttpErrorResponse;
}

/** The full bundle a provider assigns onto its `AssistantMessage` error fields. */
export interface FinalizeResult {
	/** Structured flag id from {@link classify}. */
	id: number;
	/** HTTP status, from the error or the captured response. */
	status: number | undefined;
	/** `"aborted"` when the caller cancelled, otherwise `"error"`. */
	stopReason: "aborted" | "error";
	/**
	 * User-facing message: a local abort reason, else the caller's abort reason, else from {@link formatMessage}.
	 * Never blank: an error that formats to nothing is described by {@link describeBlankError}.
	 */
	message: string;
	/** The error is a usage limit for the requested model alone ({@link isModelScopedLimit}). */
	modelScoped: boolean;
	/** Trusted pre-acceptance refusal proof carried from the provider error, when available. */
	providerRejection?: ProviderRejection;
}

/**
 * Build the complete error bundle for a provider catch block, replacing the
 * `stopReason` / `errorStatus` / `errorId` / `errorMessage` boilerplate.
 *
 * `stopReason` comes from the abort tracker (caller intent dominates) or, when
 * no tracker is supplied, the raw `signal.aborted`. The message is, in order, a
 * local abort reason (e.g. a first-event timeout), the reason the caller passed
 * to `abort()` (e.g. "Interrupted by user"), or the formatted error. Message
 * formatting is wrapped so a formatter throw can never skip the caller's `stream.end()`.
 */
export async function finalize(error: unknown, opts: FinalizeOptions = {}): Promise<FinalizeResult> {
	const aborted = opts.abortTracker ? opts.abortTracker.wasCallerAbort() : opts.signal?.aborted === true;
	const errorStatus = status(error);
	const currentStatus = errorStatus ?? opts.capturedErrorResponse?.status;

	let message: string;
	try {
		const localReason = opts.abortTracker?.getLocalAbortReason();
		const callerReason = opts.abortTracker
			? opts.abortTracker.getCallerAbortReason()
			: callerAbortReason(opts.signal);
		message = localReason?.message ?? callerReason ?? (await formatMessage(error, opts));
	} catch {
		message = error instanceof Error ? error.message : String(error);
	}
	// Judge only the cause: the retry hint and local request-dump lines after it name none, and stay.
	const withoutDump = stripRawHttpRequestDiagnostics(message);
	const cause = stripRetryAfterHint(withoutDump);
	let blankUsageLimit = false;
	if (!cause.trim()) {
		// A blank 429/402 body is a usage limit on status alone, unless it says when to retry: that is a
		// throttle, which stays transient like a worded 429.
		blankUsageLimit = cause === withoutDump && isUsageLimitOutcome(currentStatus, cause);
		const description = describeBlankError(error, opts.provider, currentStatus, blankUsageLimit);
		message = `${description}${message.slice(cause.length)}`;
	}

	// A captured status is transport context for the original error. Put it at
	// the root of the classification cause chain so terminal 4xx policy governs
	// nested diagnostics before they can contribute transient flags.
	const classificationError =
		errorStatus === undefined && currentStatus !== undefined ? { status: currentStatus, cause: error } : error;

	const id = classifyMessage({
		api: opts.api,
		provider: opts.provider,
		model: opts.model,
		errorId: classify(classificationError, opts.api),
		errorMessage: message,
		errorStatus: currentStatus,
	});
	let finalId = blankUsageLimit ? addFlag(id, Flag.UsageLimit) : id;
	// A server or gateway that answered `x-should-retry: false` already ruled out
	// replaying this transient failure: spend the model's retry budget so turn
	// recovery walks the fallback chain instead (#22735). Usage limits stay with
	// credential rotation, which sends a different request.
	if (
		is(finalId, Flag.Transient) &&
		!is(finalId, Flag.UsageLimit) &&
		getShouldRetryFromHeaders(getHeadersFromError(error) ?? opts.capturedErrorResponse?.headers) === false
	) {
		finalId = addFlag(finalId, Flag.RetriesExhausted);
	}

	const result: FinalizeResult = {
		id: finalId,
		status: currentStatus,
		stopReason: aborted ? "aborted" : "error",
		message,
		modelScoped: isModelScopedLimit(error),
	};
	const rejection = aborted ? undefined : providerRejectionOf(error);
	return rejection === undefined ? result : { ...result, providerRejection: rejection };
}

/**
 * Cause text for a failure that formats to nothing: an `Error` with an empty
 * message, an error frame without a payload, or a thrown `undefined`. Names the
 * provider and whatever the error still carries (HTTP status, error code or
 * type, its cause's message), else the kind of value thrown. A blank usage-limit
 * status names only the status, in a form `isOpaqueStatusBody` still reads as
 * opaque, so text-based usage and billing checks keep their verdict.
 */
function describeBlankError(
	error: unknown,
	provider: string | undefined,
	httpStatus: number | undefined,
	usageLimit: boolean,
): string {
	const prefix = `${provider ?? "Provider"} request failed:`;
	if (usageLimit) return `${prefix} HTTP ${httpStatus} (no body)`;
	const details: string[] = [];
	if (httpStatus !== undefined) details.push(`HTTP ${httpStatus}`);
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && error.code) {
		details.push(error.code);
	}
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message.trim() : "";
	if (cause) details.push(cause);
	if (details.length === 0) {
		details.push(error instanceof Error ? `${error.name} without a message` : `${String(error)} thrown`);
	}
	return `${prefix} ${details.join(", ")}`;
}
