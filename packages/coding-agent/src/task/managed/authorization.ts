/**
 * Authorization, not description: a policy answer is accepted only as a choice
 * among the engine's own offers, and the resulting authorization is enforced at
 * the provider send of every managed child request — after the payload hooks,
 * on every retry and after any revival — so a substituted model, level or
 * account never sends a byte.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { type ApiKey, isApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { isRecord } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { AgentSession } from "../../session/agent-session";
import type { ManagedJournal } from "./journal";
import { offeredLevels } from "./offers";
import { ManagedRoutingError } from "./policy";
import type { ManagedAuthorization, ManagedDecisionFacts, ManagedOffer, ManagedRouteAuthorization } from "./types";

/** What the engine asked the policy for one item. */
export interface DispatchItemContext {
	item: string;
	agent: string;
	offers: ManagedOffer[];
	/** Trusted pin (plan row or owner mention): the decision must be exactly this route. */
	pin?: string;
	/** Exact level of a trusted pin. */
	pinLevel?: string;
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
	if (answer.refused !== undefined) throw new ManagedRoutingError(refusalMessage(answer.refused));
	function invalid(detail: string): never {
		throw new ManagedRoutingError(`Managed routing is blocked: the routing policy answer is invalid (${detail}).`);
	}
	const decisions = answer.decisions;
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
		if (
			item.pin !== undefined &&
			(chosen.route !== item.pin || (item.pinLevel !== undefined && level !== item.pinLevel))
		) {
			invalid(`item ${item.item} moved its pin ${item.pin}`);
		}
		const holds = decisionHolds(decision, Math.max(1, item.rows?.length ?? 0));
		if (typeof holds === "string") invalid(`item ${item.item} ${holds}`);
		const facts: ManagedDecisionFacts = {
			...(typeof decision.class === "string" ? { class: decision.class } : {}),
			...(typeof decision.tier === "string" ? { tier: decision.tier } : {}),
			...(typeof decision.reason === "string" ? { reason: decision.reason } : {}),
		};
		return {
			kind: "route",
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

	constructor(
		grant: ManagedAuthorization | undefined,
		settings: Settings,
		journal?: Pick<ManagedJournal, "attemptRevoked">,
	) {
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
				const resolved = await key(context);
				const credentialId = typeof resolved === "object" ? resolved.credentialId : undefined;
				if (credentialId !== undefined) this.#pools.add(poolOf(model.provider, credentialId));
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
		// The phase that authorized this child ended (or replaced its attempt): nothing more is sent.
		if (grant.journalAttempt !== undefined && this.#journal?.attemptRevoked(grant.journalAttempt)) {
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
