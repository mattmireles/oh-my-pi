/**
 * Authorization, not description: a policy answer is accepted only as a choice
 * among the engine's own offers, and the resulting authorization is enforced at
 * the provider send of every managed child request — after the payload hooks,
 * on every retry and after any revival — so a substituted model, level or
 * account never sends a byte.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { AgentSession } from "../../session/agent-session";
import { offeredLevels } from "./offers";
import { ManagedRoutingError } from "./policy";
import type { ManagedAuthorization, ManagedOffer, ManagedRouteAuthorization } from "./types";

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
	const invalid = (detail: string): never => {
		throw new ManagedRoutingError(`Managed routing is blocked: the routing policy answer is invalid (${detail}).`);
	};
	if (!Array.isArray(answer.decisions)) invalid("no decisions");
	const decisions = answer.decisions as unknown[];
	if (decisions.length !== context.items.length) {
		invalid(`${decisions.length} decisions for ${context.items.length} items`);
	}
	const byItem = new Map<string, Record<string, unknown>>();
	for (const decision of decisions) {
		if (!isRecord(decision) || typeof decision.item !== "string") invalid("a decision without an item");
		const entry = decision as Record<string, unknown> & { item: string };
		if (byItem.has(entry.item)) invalid(`two decisions for item ${entry.item}`);
		byItem.set(entry.item, entry);
	}
	return context.items.map(item => {
		const decision = byItem.get(item.item) ?? invalid(`no decision for item ${item.item}`);
		const offer =
			typeof decision.offer === "string"
				? item.offers.find(candidate => candidate.offer === decision.offer)
				: undefined;
		if (!offer) invalid(`item ${item.item} names no offer made for agent ${item.agent}`);
		const chosen = offer as ManagedOffer;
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
		const holds = Array.isArray(decision.holds)
			? decision.holds
			: typeof decision.hold === "string"
				? [decision.hold]
				: [];
		if (!holds.every(hold => typeof hold === "string" && hold.length > 0)) invalid(`item ${item.item} holds`);
		const rowCount = item.rows?.length ?? 0;
		if (rowCount > 1 && holds.length !== rowCount) {
			invalid(`item ${item.item} claims ${rowCount} rows but holds ${holds.length}`);
		}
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
			holds: holds as string[],
			...(chosen.credentials ? { credentials: chosen.credentials } : {}),
			...(item.rows?.length ? { rows: item.rows } : {}),
		} satisfies ManagedRouteAuthorization;
	});
}

/** The per-call selector that dispatches `authorization` through the existing `perCallModel` path. */
export function authorizedSelector(authorization: ManagedRouteAuthorization): string {
	return authorization.level ? `${authorization.route}:${authorization.level}` : authorization.route;
}

/** Payload fields that choose the served model or its reasoning, across provider wire shapes. */
const ROUTING_PAYLOAD_FIELDS = ["model", "modelId", "reasoning", "reasoning_effort", "thinking", "output_config"];

function routingFields(payload: unknown): string | undefined {
	if (!isRecord(payload)) return undefined;
	const fields: Record<string, unknown> = {};
	for (const key of ROUTING_PAYLOAD_FIELDS) if (Object.hasOwn(payload, key)) fields[key] = payload[key];
	const generation = payload.generationConfig;
	if (isRecord(generation) && Object.hasOwn(generation, "thinkingConfig")) {
		fields.thinkingConfig = generation.thinkingConfig;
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

	constructor(grant: ManagedAuthorization | undefined, settings: Settings) {
		this.#grant = grant;
		this.#settings = settings;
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
	}

	/** Throw unless a request to `model` at `options.reasoning` is exactly what the authorization allows now. */
	checkRequest(model: Model<Api>, options: { reasoning?: unknown } | undefined): void {
		const grant = this.#grant;
		if (!grant) {
			throw new ManagedRoutingError(
				"Managed routing refused this request: the subagent carries no routing authorization. Spawn it through task, eval agent() or workpool() so the routing policy can authorize it.",
			);
		}
		if (grant.kind === "specialist") return;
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

	/** Throw when a payload hook replaced the request's model or reasoning. */
	checkPayload(original: unknown, replaced: unknown): void {
		if (this.#grant?.kind === "specialist" || replaced === undefined || replaced === original) return;
		const before = routingFields(original);
		if (before === undefined || before !== routingFields(replaced)) {
			throw new ManagedRoutingError(
				"Managed routing refused a request whose before_provider_request hook replaced its model or reasoning.",
			);
		}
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
