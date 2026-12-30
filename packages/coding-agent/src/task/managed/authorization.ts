/**
 * Authorization, not description: a policy answer is accepted only as a choice
 * among the engine's own offers, and the resulting authorization is enforced at
 * the provider send of every managed child request — after the payload hooks,
 * on every retry and after any revival — so a substituted model, level or
 * account never sends a byte.
 */
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { type ProviderRejection, providerRejection, providerRejectionOf } from "@oh-my-pi/pi-ai/error";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import type { SessionAccountPoolScope } from "../../config/account-pools";
import { type ApiKey, isApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { isRecord } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting, resolveExactModelIdentity } from "../../config/model-resolver";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { AgentSession } from "../../session/agent-session";
import type { ManagedJournal } from "./journal";
import { managedRootById } from "./roots";
import { offeredLevels, REVIEW_ROLES, supportsManagedRole } from "./offers";
import { ManagedRoutingError } from "./policy";
import type { ManagedAuthorization, ManagedDecisionFacts, ManagedOffer, ManagedRouteAuthorization } from "./types";

/** What the engine asked the policy for one item. */
export interface DispatchItemContext {
	item: string;
	agent: string;
	offers: ManagedOffer[];
	/** Trusted pin (plan row, owner mention, or authorized chat pin): the decision must be exactly this route. */
	pin?: string;
	/** True when the host or owner attributed `pin`; absent for untrusted pins the policy must refuse. */
	ownerPin?: boolean;
	/** Exact level of a trusted pin or explicit effort override. */
	pinLevel?: string;
	/** Optional built-in work class override for non-row, non-pin, non-review calls. */
	taskClass?: string;
	rows?: number[];
}

/** One call's dispatch: the items and the identity every authorization is bound to. */
export interface DispatchContext {
	root: string;
	cwd: string;
	call: string;
	attempt: number;
	items: DispatchItemContext[];
}

function refusalMessage(refused: unknown): string {
	if (!isRecord(refused)) return "The routing policy refused this delegation.";
	const reason = typeof refused.reason === "string" && refused.reason.trim() ? refused.reason.trim() : undefined;
	const items = Array.isArray(refused.items)
		? refused.items
				.filter(isRecord)
				.map(entry =>
					typeof entry.reason === "string" ? `item ${String(entry.item)}: ${entry.reason}` : undefined,
				)
				.filter((line): line is string => line !== undefined)
		: [];
	return [`The routing policy refused this delegation${reason ? `: ${reason}` : "."}`, ...items].join("\n");
}

const isHoldId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/**
 * The hold ids a decision reserved, or what is wrong with them: every decision carries `hold`, and
 * `holds` (one per claimed row, defaulting to `[hold]`) has exactly `expected` entries (B3, B4).
 */
function decisionHolds(decision: Record<string, unknown>, expected: number): string[] | string {
	const hold = decision.hold;
	if (!isHoldId(hold)) return "carries no hold";
	const listed: unknown = decision.holds === undefined ? [hold] : decision.holds;
	if (!Array.isArray(listed) || !listed.every(isHoldId)) return "holds are not hold ids";
	if (listed.length !== expected) return `needs ${expected} hold(s) but carries ${listed.length}`;
	return [...new Set([...listed, hold])];
}

/** Every hold id `answer` names, valid or not, so an answer the engine rejects can still be released. */
export function holdIdsIn(answer: Record<string, unknown>): string[] {
	const ids = new Set<string>();
	for (const decision of Array.isArray(answer.decisions) ? answer.decisions : []) {
		if (!isRecord(decision)) continue;
		if (isHoldId(decision.hold)) ids.add(decision.hold);
		if (Array.isArray(decision.holds)) for (const hold of decision.holds) if (isHoldId(hold)) ids.add(hold);
	}
	return [...ids];
}

/**
 * The authorization of every item from a `dispatch` answer, in item order. Throws
 * {@link ManagedRoutingError} for a refusal or for any answer that is not exactly
 * one valid choice per item among that item's offers.
 */
export function authorizationsFromAnswer(
	answer: Record<string, unknown>,
	context: DispatchContext,
): ManagedRouteAuthorization[] {
	if (answer.refused !== undefined) {
		throw new ManagedRoutingError(refusalMessage(answer.refused), { category: "policy-refused" });
	}
	function invalid(detail: string): never {
		throw new ManagedRoutingError(`Managed routing is blocked: the routing policy answer is invalid (${detail}).`, {
			category: "policy-answer-invalid",
		});
	}
	const decisions = answer.decisions;
	const reserved = new Set<string>();
	if (!Array.isArray(decisions)) invalid("no decisions");
	if (decisions.length !== context.items.length) {
		invalid(`${decisions.length} decisions for ${context.items.length} items`);
	}
	const byItem = new Map<string, Record<string, unknown>>();
	for (const decision of decisions) {
		if (!isRecord(decision) || typeof decision.item !== "string") invalid("a decision without an item");
		if (byItem.has(decision.item)) invalid(`two decisions for item ${decision.item}`);
		byItem.set(decision.item, decision);
	}
	return context.items.map(item => {
		const decision = byItem.get(item.item) ?? invalid(`no decision for item ${item.item}`);
		const offer =
			typeof decision.offer === "string"
				? item.offers.find(candidate => candidate.offer === decision.offer)
				: undefined;
		if (!offer) invalid(`item ${item.item} names no offer made for agent ${item.agent}`);
		const chosen = offer;
		if (chosen.harness === "antigravity" && !chosen.route.startsWith("acp:antigravity/")) {
			invalid(`item ${item.item} native Antigravity offer has invalid route ${JSON.stringify(chosen.route)}`);
		}
		if (chosen.harness === "omp" && chosen.route.startsWith("acp:")) {
			invalid(`item ${item.item} OMP offer has ACP route ${JSON.stringify(chosen.route)}`);
		}
		if (decision.route !== undefined && decision.route !== chosen.route) {
			invalid(`item ${item.item} route ${JSON.stringify(decision.route)} is not its offer's`);
		}
		if (decision.pool !== undefined && decision.pool !== chosen.pool) {
			invalid(`item ${item.item} pool is not its offer's`);
		}
		const level = decision.level;
		if (chosen.levels.length > 0) {
			if (typeof level !== "string" || !chosen.levels.includes(level)) {
				invalid(`item ${item.item} level ${JSON.stringify(level)} is not offered for ${chosen.route}`);
			}
		} else if (level !== undefined) {
			invalid(`item ${item.item} names a level for ${chosen.route}, which has none`);
		}
		const pinMatches =
			item.pin !== undefined &&
			(chosen.route === item.pin || (!item.pin.includes("/") && chosen.route.split("/").pop() === item.pin));
		if (item.pin !== undefined && (!pinMatches || (item.pinLevel !== undefined && level !== item.pinLevel))) {
			invalid(`item ${item.item} moved its pin ${item.pin}`);
		}
		const holds = decisionHolds(decision, Math.max(1, item.rows?.length ?? 0));
		if (typeof holds === "string") invalid(`item ${item.item} ${holds}`);
		let retry: ManagedRouteAuthorization["retry"];
		let reviewRetry: ManagedRouteAuthorization["reviewRetry"];
		if (answer.protocol === 2) {
			if (
				decision.route !== chosen.route ||
				decision.pool !== chosen.pool ||
				decision.harness !== chosen.harness ||
				JSON.stringify(decision.rows) !== JSON.stringify(item.rows) ||
				holds.length !== (item.rows?.length ?? 1) ||
				holds[0] !== decision.hold ||
				holds.some(hold => reserved.has(hold))
			)
				invalid("mismatched binding or holds");
			for (const hold of holds) reserved.add(hold);
			if (decision.retry !== undefined) {
				const metadata = decision.retry;
				// Review-class authority belongs to review roles only, and review roles carry only review authority (CLI: reviews.ts isReviewRole).
				const review = decision.class === "reviews";
				if (
					!isRecord(metadata) ||
					typeof metadata.digest !== "string" ||
					!/^[a-f0-9]{64}$/.test(metadata.digest) ||
					!Array.isArray(metadata.tiers) ||
					metadata.tiers.length !== holds.length ||
					!metadata.tiers.every(tier => typeof tier === "string" && /^[SABCDF]$/.test(tier)) ||
					metadata.tiers[0] !== decision.tier ||
					!decision.class ||
					review !== REVIEW_ROLES.has(item.agent) ||
					item.pin ||
					// Review authority is rowless and may name any ranked review route, LunaRoute included; a non-review
					// retry never does, since LunaRoute is only a terminal fallback.
					(review ? (item.rows?.length ?? 0) > 0 : chosen.route.startsWith("lunaroute/"))
				)
					invalid("invalid replacement authority");
				const authority = { digest: metadata.digest, tiers: metadata.tiers };
				if (review) reviewRetry = authority;
				else retry = authority;
			}
		}
		const facts: ManagedDecisionFacts = {
			...(typeof decision.class === "string" ? { class: decision.class } : {}),
			...(typeof decision.tier === "string" ? { tier: decision.tier } : {}),
			...(typeof decision.reason === "string" ? { reason: decision.reason } : {}),
		};
		return {
			kind: "route",
			...(answer.protocol === 2
				? {
						protocol: 2 as const,
						...(retry ? { retry } : {}),
						...(reviewRetry ? { reviewRetry } : {}),
					}
				: {}),
			harness: chosen.harness,
			offer: chosen.offer,
			root: context.root,
			cwd: context.cwd,
			call: context.call,
			item: item.item,
			attempt: context.attempt,
			agent: item.agent,
			route: chosen.route,
			...(typeof level === "string" ? { level } : {}),
			pool: chosen.pool,
			holds,
			...(chosen.credentials ? { credentials: chosen.credentials } : {}),
			...(item.rows?.length ? { rows: item.rows } : {}),
			...(Object.keys(facts).length > 0 ? { decision: facts } : {}),
		} satisfies ManagedRouteAuthorization;
	});
}

/** The per-call selector that dispatches `authorization` through the existing `perCallModel` path. */
export function authorizedSelector(authorization: ManagedRouteAuthorization): string {
	return authorization.level ? `${authorization.route}:${authorization.level}` : authorization.route;
}

/** A dotted path into a request payload. */
type FieldPath = readonly string[];

const RESPONSES_ROUTING: readonly FieldPath[] = [["model"], ["reasoning"], ["models"], ["provider"], ["fallbacks"]];
/** Chat Completions dialects: OpenRouter routing (`provider.order/only`, `models`) and every thinking switch. */
const CHAT_ROUTING: readonly FieldPath[] = [
	["model"],
	["models"],
	["provider"],
	["reasoning"],
	["reasoning_effort"],
	["thinking"],
	["enable_thinking"],
	["chat_template_kwargs"],
	["fallbacks"],
];
const ANTHROPIC_ROUTING: readonly FieldPath[] = [["model"], ["thinking"], ["output_config"], ["fallbacks"]];
const GOOGLE_ROUTING: readonly FieldPath[] = [
	["model"],
	["config", "thinkingConfig"],
	["generationConfig", "thinkingConfig"],
	["request", "generationConfig", "thinkingConfig"],
];
/** Converse puts the model in the URL and reasoning in `additionalModelRequestFields`; InvokeModel sends Anthropic's body. */
const BEDROCK_ROUTING: readonly FieldPath[] = [
	["modelId"],
	["additionalModelRequestFields"],
	["thinking"],
	["output_config"],
	["anthropic_beta"],
];

/**
 * Payload fields that choose the served model, its routing or its reasoning, per wire API
 * (`model.api`). A `before_provider_request` hook may rewrite anything else (messages, tools,
 * metadata); these must reach the provider exactly as the engine built them.
 */
const ROUTING_FIELDS: Readonly<Record<string, readonly FieldPath[]>> = {
	"anthropic-messages": ANTHROPIC_ROUTING,
	"openai-responses": RESPONSES_ROUTING,
	"openai-codex-responses": RESPONSES_ROUTING,
	"azure-openai-responses": RESPONSES_ROUTING,
	"openai-completions": CHAT_ROUTING,
	// OpenRouter speaks Responses or Chat Completions.
	openrouter: [...RESPONSES_ROUTING, ...CHAT_ROUTING],
	"google-generative-ai": GOOGLE_ROUTING,
	"google-vertex": GOOGLE_ROUTING,
	"google-interactions": [["model"], ["generation_config", "thinking_level"]],
	"bedrock-converse-stream": BEDROCK_ROUTING,
	"ollama-chat": [["model"], ["think"]],
};

/** Every known routing path, for an API without its own entry. */
const DEFAULT_ROUTING: readonly FieldPath[] = [
	...new Map(
		Object.values(ROUTING_FIELDS)
			.flat()
			.map(path => [path.join("."), path] as const),
	).values(),
];

/** The routing fields of `payload` for `api`, serialized for comparison (a missing field stays absent). */
function routingSnapshot(payload: unknown, api: string | undefined): string {
	const paths =
		(api !== undefined && Object.hasOwn(ROUTING_FIELDS, api) ? ROUTING_FIELDS[api] : undefined) ?? DEFAULT_ROUTING;
	const fields: Array<[string, unknown]> = [];
	for (const path of paths) {
		let value: unknown = payload;
		for (const key of path) value = isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
		if (value !== undefined) fields.push([path.join("."), value]);
	}
	return JSON.stringify(fields);
}

/**
 * Enforcement point of one managed child session. The sdk consults it for every main-loop request
 * before the provider is called and again on the payload a `before_provider_request` hook returns.
 */
export class ManagedSessionGate {
	#grant: ManagedAuthorization | undefined;
	readonly #settings: Settings;
	/** The root's journal, which says whether this child's attempt was revoked; absent on a thread without the root. */
	readonly #journal: Pick<ManagedJournal, "attemptRevoked"> | undefined;
	/** Pools of the credentials this child's requests resolved (`null`: a login whose pool is unprovable). */
	readonly #pools = new Set<string | null>();
	#credentialId?: number;
	#requests = 0;
	#requestModel?: Model<Api>;
	#hooks = false;
	#rejection?: ProviderRejection;
	#denied?: number | "native-retry";
	#onSend?: () => void;
	readonly #scope?: SessionAccountPoolScope;
	readonly #registry?: ModelRegistry;

	constructor(
		grant: ManagedAuthorization | undefined,
		settings: Settings,
		journal?: Pick<ManagedJournal, "attemptRevoked">,
		scope?: SessionAccountPoolScope,
		registry?: ModelRegistry,
	) {
		this.#registry = registry;
		this.#scope = scope;
		this.#grant = grant;
		this.#settings = settings;
		this.#journal = journal;
	}

	/**
	 * Wrap the session's key source so the credential each request resolves is recorded with its pool,
	 * read from the auth layer (`poolOf`) at the moment the key is chosen: the serving evidence of the
	 * subscription, never inferred from the schedule. A static or runtime key names no stored login and
	 * records nothing.
	 */
	trackCredentials(
		getApiKey: (model: Model<Api>) => ApiKey | undefined | Promise<ApiKey | undefined>,
		poolOf: (provider: string, credentialId: number) => string | null,
	): (model: Model<Api>) => Promise<ApiKey | undefined> {
		return async model => {
			const key = await getApiKey(model);
			if (!isApiKeyResolver(key)) return key;
			return async context => {
				// The native auth driver must not retry the bearer or rotate on an inferred stream error.
				if (
					this.#grant?.kind === "route" &&
					this.#grant.protocol === 2 &&
					(context.error !== undefined || context.lastChance)
				)
					return undefined;
				const resolved = await key(context);
				const credentialId = typeof resolved === "object" ? resolved.credentialId : undefined;
				if (credentialId !== undefined) {
					const pool = poolOf(model.provider, credentialId);
					this.#pools.add(pool);
					this.#credentialId = credentialId;
					const grant = this.#grant;
					if (grant?.kind === "route" && grant.protocol === 2 && pool !== grant.pool) {
						throw new ManagedRoutingError("The resolved subscription is not the authorized one.");
					}
				}
				return resolved;
			};
		};
	}

	/**
	 * The pool this child was served from: absent while no request resolved a stored login; otherwise the
	 * first pool that is not the authorized one when requests used several, else the one pool used.
	 */
	servedPool(): string | null | undefined {
		if (this.#pools.size === 0) return undefined;
		const authorized = this.#grant?.kind === "route" ? this.#grant.pool : undefined;
		const pools = [...this.#pools];
		const unexpected = pools.findIndex(pool => pool !== authorized);
		return pools[unexpected === -1 ? 0 : unexpected];
	}

	get grant(): ManagedAuthorization | undefined {
		return this.#grant;
	}

	/** A managed attempt has one physical send per turn. Successful HTTP, including SSE errors, is never replaceable. */
	transport(model: Model<Api>, options: SimpleStreamOptions, hooks: boolean): SimpleStreamOptions | undefined {
		const grant = this.#grant;
		if (grant?.kind !== "route" || grant.protocol !== 2) return;
		if (grant.credentials && this.#credentialId === undefined)
			throw new ManagedRoutingError("The authorized credential was not resolved.");
		if (grant.level && (options.disableReasoning || options.forceReasoningOff || options.minimizeEffort)) {
			throw new ManagedRoutingError("The provider request cannot suppress or minimize the authorized effort.");
		}
		this.#onSend?.();
		this.#onSend = undefined;
		const first = ++this.#requests === 1;
		this.#requestModel = model;
		this.#hooks = hooks;
		this.#rejection = undefined;
		const stop = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
		let approvedPayload = false;
		let sent = false;
		const refuseRetry = () => {
			this.#denied ??= "native-retry";
			stop.abort();
			throw new ManagedRoutingError("Native provider retry is disabled on a managed attempt.");
		};
		return {
			signal,
			declaredThinkingOnly: true,
			maxHttpAttempts: 1,
			// Thinking probes install their own onPayload hook. A transport call that skipped the
			// approved payload path cannot consume this attempt or supply its rejection evidence.
			onPayload: async (payload, target, signal) => {
				if (approvedPayload || sent) refuseRetry();
				const replacement = await options.onPayload?.(payload, target, signal);
				approvedPayload = true;
				return replacement;
			},
			preferWebsockets: false,
			codexSseMaxAttempts: 1,
			maxRetryDelayMs: 0,
			providerRetryWait: refuseRetry,
			onProviderRetry: refuseRetry,
			fetch: transportFetch(
				model,
				options.fetch,
				() => {
					signal.throwIfAborted();
					if (!approvedPayload) throw new ManagedRoutingError("A managed request bypassed payload approval.");
					if (sent) refuseRetry();
					this.checkRequest(model, options);
					sent = true;
				},
				undefined,
				async (response, input, init) => {
					if (response.ok) return;
					this.#denied = response.status;
					const url = new URL(input instanceof Request ? input.url : String(input));
					const method = init?.method ?? (input instanceof Request ? input.method : undefined);
					if (
						method === "POST" &&
						/\/(messages|responses|chat\/completions)$/.test(url.pathname) &&
						url.origin === new URL(model.baseUrl).origin &&
						!signal.aborted
					) {
						const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
						const active =
							requestSignal && requestSignal !== signal ? AbortSignal.any([signal, requestSignal]) : signal;
						const proof = await providerRejection(response, active);
						// A later denial cools its own credential too; it can never restart the turn.
						if (proof) await this.#recordRejectionBlock(proof, model.provider, model.id);
						if (first && !hooks && !active.aborted) this.#rejection = proof;
					}
					// Stop SDK/auth retry before it can rotate a key or wait on a reset. The caller's signal is untouched.
					stop.abort();
					// The bounded reader owns this denial. Never hand a consumed or stalled body to the SDK.
					throw stop.signal.reason;
				},
			),
		};
	}

	/** True when the refusal produced no accepted output, usage, retry or response identity. */
	#isUnacceptedRefusal(message: AssistantMessage): boolean {
		if (message.content.length || message.responseId || message.providerRetries?.length) return false;
		if (message.stopReason !== "error" && message.stopReason !== "aborted") return false;
		const { cost, ...usage } = message.usage;
		return !Object.values(usage).some(Boolean) && !Object.values(cost).some(Boolean);
	}

	/** Record the refused login's block, which also covers refusals that cannot be replaced. */
	async #recordRejectionBlock(proof: ProviderRejection, provider: string, modelId: string): Promise<void> {
		if (this.#credentialId === undefined) return;
		if (!this.#registry) throw new ManagedRoutingError("Could not confirm the rejected credential block.");
		const block = await this.#registry.authStorage.limits.markReached(provider, undefined, {
			...proof,
			modelId,
			credentialId: this.#credentialId,
			recordOnly: true,
		});
		if (!block.blockedUntilMs) throw new ManagedRoutingError("Could not confirm the rejected credential block.");
	}

	/** The provider's private retry stop is not a caller cancellation. Restore its failure before publication. */
	async reportDenial(message: AssistantMessage, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return;
		const failed = message.stopReason === "error" || message.stopReason === "aborted";
		if (failed) {
			const proof = providerRejectionOf(message);
			if (proof && this.#isUnacceptedRefusal(message)) {
				const model = this.#requestModel;
				await this.#recordRejectionBlock(proof, model?.provider ?? message.provider, model?.id ?? message.model);
			}
		}
		const denial = this.#denied;
		if (denial === undefined || !failed) return;
		const status = typeof denial === "number" ? denial : undefined;
		message.stopReason = "error";
		message.errorStatus = status;
		message.errorId = undefined;
		message.stopDetails = undefined;
		message.errorClassificationMessage = undefined;
		message.errorMessage = `Provider request failed${status ? ` (HTTP ${status})` : ""}; not replayed. Check provider availability and Settings › Models.`;
	}

	/** Consume the direct denial once. A usage or billing frame outweighs a provider error code. */
	async takeRejection(message: AssistantMessage): Promise<ProviderRejection | undefined> {
		const direct = this.#rejection;
		this.#rejection = undefined;
		const proof = direct ?? (!this.#hooks ? providerRejectionOf(message) : undefined);
		if (!proof || this.#requests !== 1 || !this.#isUnacceptedRefusal(message)) return;
		if (direct === undefined) {
			const model = this.#requestModel;
			await this.#recordRejectionBlock(proof, model?.provider ?? message.provider, model?.id ?? message.model);
		}
		return proof;
	}

	/** Install the paired policy's decision only after the prior attempt's terminal acknowledgement. */
	replace(next: ManagedRouteAuthorization, onSend: () => void): void {
		const prior = this.#grant;
		const priorAuthority = prior?.kind === "route" ? (prior.retry ?? prior.reviewRetry) : undefined;
		if (
			prior?.kind !== "route" ||
			!priorAuthority ||
			!this.#scope ||
			next.protocol !== 2 ||
			prior.harness === "antigravity" ||
			next.harness === "antigravity" ||
			next.call !== prior.call ||
			next.item !== prior.item ||
			next.root !== prior.root ||
			next.attempt <= prior.attempt ||
			next.agent !== prior.agent ||
			(prior.retry !== undefined && next.reviewRetry !== undefined) ||
			(prior.reviewRetry !== undefined && next.retry !== undefined)
		) {
			throw new ManagedRoutingError("Invalid managed attempt transition.");
		}
		const credentials = next.credentials;
		this.#scope.replace(credentials ? { [credentials.provider]: credentials.identityKeys } : {});
		this.#grant = next;
		this.#credentialId = undefined;
		this.#requestModel = undefined;
		this.#hooks = false;
		this.#pools.clear();
		this.#requests = 0;
		this.#denied = undefined;
		this.#onSend = onSend;
	}

	/**
	 * Adopt a fresh authorization for new work on this live child (a workpool follow-up turn). It
	 * must name the same route, level and pool: a live child never changes route.
	 */
	reauthorize(next: ManagedAuthorization): void {
		const current = this.#grant;
		if (
			current?.kind !== next.kind ||
			(current.kind === "route" &&
				next.kind === "route" &&
				(current.route !== next.route || current.level !== next.level || current.pool !== next.pool))
		) {
			throw new ManagedRoutingError(
				"Managed routing refused the follow-up: its authorization does not match the running subagent's route. Start a fresh task instead.",
			);
		}
		this.#grant = next;
		// Each authorized turn proves its own pool: evidence from an earlier turn never carries over.
		this.#denied = undefined;
		this.#credentialId = undefined;
		this.#pools.clear();
	}

	/** Throw unless a request to `model` at `options.reasoning` is exactly what the authorization allows now. */
	checkRequest(model: Model<Api>, options: { reasoning?: unknown } | undefined): void {
		const grant = this.#grant;
		if (!grant) {
			throw new ManagedRoutingError(
				"Managed routing refused this request: the subagent carries no routing authorization. Spawn it through task, eval agent() or workpool() so the routing policy can authorize it.",
			);
		}
		if (grant.kind === "exempt") return;
		if (grant.harness === "antigravity") {
			throw new ManagedRoutingError("Native Antigravity authorizations cannot run through the OMP send gate.");
		}
		if (grant.hostTask) {
			const root = managedRootById(grant.root);
			const admission = root?.tasks.get(grant.call);
			const attempt = grant.journalAttempt && root?.journal.attempt(grant.journalAttempt);
			if (
				!admission ||
				!attempt ||
				!attempt.child ||
				attempt.state !== "active" ||
				attempt.call !== grant.call ||
				attempt.item !== grant.item ||
				(attempt.taskDigest ?? attempt.digest) !== admission.digest
			)
				throw new ManagedRoutingError("The host task is no longer active.");
			admission.check();
		}
		if (grant.protocol === 2) {
			if (this.#denied !== undefined) throw new ManagedRoutingError("The provider rejected this authorization.");
			// The session may have refitted a private model copy before a grant or capability was withdrawn.
			const live = this.#registry && resolveExactModelIdentity(grant.route, this.#registry);
			if (model.thinking?.unverified || live?.thinking?.unverified)
				throw new ManagedRoutingError("The authorized model no longer declares its thinking levels.");
			if (
				!live ||
				live.api !== model.api ||
				live.baseUrl !== model.baseUrl ||
				(grant.level && !offeredLevels(live, { settings: this.#settings }).includes(grant.level))
			) {
				throw new ManagedRoutingError("The authorized model or effort is no longer available.");
			}
			if (!supportsManagedRole(grant.agent, model) || !supportsManagedRole(grant.agent, live)) {
				throw new ManagedRoutingError(
					"This managed specialist needs a model with image input and tools. Check Settings › Models.",
				);
			}
			if (grant.credentials) {
				const login = this.#registry!.authStorage.usage.credentialPools(live.provider, live.id).find(
					row => row.credentialId === this.#credentialId,
				);
				if (
					!login?.identityKey ||
					login.blocked ||
					!grant.credentials.identityKeys.includes(login.identityKey) ||
					(login.pool ?? null) !== grant.pool
				) {
					throw new ManagedRoutingError("The authorized login is no longer available for this model.");
				}
			}
		}
		// The phase that authorized this child ended (or replaced its attempt): nothing more is sent.
		if (
			grant.journalAttempt !== undefined &&
			this.#journal?.attemptRevoked(grant.journalAttempt, grant.protocol === 2)
		) {
			throw new ManagedRoutingError(
				"Managed routing refused this request: the plan phase that authorized this subagent ended, so it sends nothing more.",
			);
		}
		const route = formatModelStringWithRouting(model);
		if (route !== grant.route) {
			throw new ManagedRoutingError(
				`Managed routing refused a request to ${route}: this subagent is authorized for ${grant.route} only.`,
			);
		}
		const reasoning = options?.reasoning === undefined ? undefined : String(options.reasoning);
		if (reasoning !== grant.level) {
			throw new ManagedRoutingError(
				`Managed routing refused a request at thinking level ${reasoning ?? "none"}: this subagent is authorized for ${grant.level ?? "none"}.`,
			);
		}
		if (grant.level !== undefined && !offeredLevels(model, { settings: this.#settings }).includes(grant.level)) {
			throw new ManagedRoutingError(
				`Managed routing refused a request: ${grant.route} at ${grant.level} is no longer within the effort ceiling or supported levels. Start a fresh task.`,
			);
		}
	}

	/**
	 * The routing fields of a payload about to go through the `before_provider_request` hooks. Taken
	 * before the hooks run, so a hook that mutates the payload in place is caught too.
	 */
	payloadRouting(payload: unknown, model: Model<Api> | undefined): string | undefined {
		return this.#grant?.kind === "exempt" ? undefined : routingSnapshot(payload, model?.api);
	}

	/** Throw when the payload the hooks hand back routes differently from `before` ({@link payloadRouting}). */
	checkPayload(before: string | undefined, sent: unknown, model: Model<Api> | undefined): void {
		if (before === undefined || before === routingSnapshot(sent, model?.api)) return;
		throw new ManagedRoutingError(
			"Managed routing refused a request whose before_provider_request hook changed its model, routing or reasoning.",
		);
	}
}

const gates = new WeakMap<AgentSession, ManagedSessionGate>();

export function bindManagedGate(session: AgentSession, gate: ManagedSessionGate): void {
	gates.set(session, gate);
}

/** The gate of a managed child session; undefined for sessions outside a managed tree. */
export function managedGateOf(session: AgentSession): ManagedSessionGate | undefined {
	return gates.get(session);
}
