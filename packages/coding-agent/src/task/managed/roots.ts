/**
 * Managed root sessions of this process (or worker thread) and their plan
 * state. A root is created when a main session starts with a policy command;
 * its spawn tree is every session whose `rootSessionId` names it, so a child
 * built by any entry (task, eval, workpool, Vibe, restore, revival) is found
 * managed even when that entry forgot to carry an authorization.
 *
 * Phase row claims are process-wide, keyed by worktree, plan path, phase and
 * digest, so two worktrees on the same plan revision claim independently and
 * two calls in one worktree serialize on the same set.
 */
import type { ToolSession } from "../../tools";
import { spawnRootSessionId } from "../root-session";
import { ManagedJournal } from "./journal";
import { type SubagentPolicy, subagentPolicyBlocked } from "./policy-argv";
import { ManagedRoutingError } from "./policy";
import type { ManagedPhaseBinding, ManagedRouteAuthorization } from "./types";

/** Live state of one managed root. */
export class ManagedRoot {
	/** The trusted launch value: the policy command's argv, or the host's managed-blocked reason. */
	readonly policy: SubagentPolicy;
	/** Every session id this root has held; a child spawned before `/new` still names the old one. */
	readonly #ids = new Set<string>();
	#currentId: (() => string | undefined) | undefined;
	/** An admitted user invocation of a plan-executing skill armed this root. */
	armed = false;
	/** The bound phase per worktree. */
	readonly bindings = new Map<string, ManagedPhaseBinding>();
	/** Durable record of this root's phase attempts and commit consumption (persisted once a session store attaches). */
	readonly journal = new ManagedJournal();
	/** Latest authorization of each child agent, for reauthorizing its follow-up work. */
	readonly children = new Map<string, ManagedRouteAuthorization>();

	constructor(policy: SubagentPolicy) {
		this.policy = policy;
	}

	/** Why this root is managed-blocked (the host's reason); undefined when its policy can run. */
	get blocked(): string | undefined {
		return subagentPolicyBlocked(this.policy);
	}

	/** The policy command's argv; throws the managed-blocked refusal when the host gave none. */
	argv(): readonly string[] {
		const policy = this.policy;
		if ("blocked" in policy) throw new ManagedRoutingError(`Managed routing is blocked: ${policy.blocked}`);
		return policy;
	}

	/** Start answering for the session whose current id `currentId` reads. */
	attach(currentId: () => string | undefined): void {
		this.#currentId = currentId;
		roots.add(this);
	}

	/** Stop answering for any session (the root session ended). */
	detach(): void {
		roots.delete(this);
	}

	/** Remember a root id seen from another thread (worker adoption). */
	adoptId(id: string): void {
		this.#ids.add(id);
		roots.add(this);
	}

	owns(id: string): boolean {
		const current = this.#currentId?.();
		if (current !== undefined) this.#ids.add(current);
		return this.#ids.has(id);
	}
}

const roots = new Set<ManagedRoot>();

/** The managed root whose tree `rootSessionId` belongs to. */
export function managedRootById(rootSessionId: string | undefined): ManagedRoot | undefined {
	if (rootSessionId === undefined || roots.size === 0) return undefined;
	for (const root of roots) if (root.owns(rootSessionId)) return root;
	return undefined;
}

/** The managed root a spawn from `session` joins, when the session is in a managed tree. */
export function managedRootFor(
	session: Pick<ToolSession, "taskDepth" | "getSessionId" | "getRootSessionId">,
): ManagedRoot | undefined {
	return managedRootById(spawnRootSessionId(session));
}

/** What a worker thread needs to treat a spawn tree as managed. */
export interface ManagedRootSnapshot {
	rootSessionId: string;
	policy: SubagentPolicy;
}

export function managedRootSnapshot(rootSessionId: string | undefined): ManagedRootSnapshot | undefined {
	const root = managedRootById(rootSessionId);
	return root && rootSessionId !== undefined ? { rootSessionId, policy: root.policy } : undefined;
}

/** Register a main-thread root in this worker, once per root id. */
export function adoptManagedRoot(snapshot: ManagedRootSnapshot): void {
	if (managedRootById(snapshot.rootSessionId)) return;
	new ManagedRoot(snapshot.policy).adoptId(snapshot.rootSessionId);
}

/** Skills whose admitted user invocation arms plan execution on a managed root. */
const PLAN_EXECUTION_SKILLS: Readonly<Record<string, true>> = { "execute-plan": true, "execute-plan-hardcore": true };

/**
 * Arm `root` for a delivered user invocation of `skillName` (RPC skill metadata, never message
 * text): until `begin_plan_phase` binds a phase, its row work and phase commits are refused.
 */
export function armManagedRootForSkill(root: ManagedRoot | undefined, skillName: string): void {
	if (root && Object.hasOwn(PLAN_EXECUTION_SKILLS, skillName)) root.armed = true;
}

/**
 * Arms a managed root when an admitted plan-executing skill invocation is actually delivered. A
 * direct invocation is delivered as it is admitted; a queued one only once the agent records it off
 * the queue (its `message_end`), so an invocation removed or cancelled while queued never arms.
 * Queued messages are matched by identity, as the session's own queue tracks them.
 */
export class ManagedSkillArming<M extends object> {
	readonly #root: () => ManagedRoot | undefined;
	readonly #isQueued: (message: M) => boolean;
	/** Queued invocations not yet delivered, with their skill. */
	readonly #pending = new Map<M, string>();

	constructor(root: () => ManagedRoot | undefined, isQueued: (message: M) => boolean) {
		this.#root = root;
		this.#isQueued = isQueued;
	}

	/** An RPC skill invocation was admitted: run now (`queuedMessage` absent) or onto a queue as `queuedMessage`. */
	admitted(skillName: string, queuedMessage?: M): void {
		if (!Object.hasOwn(PLAN_EXECUTION_SKILLS, skillName) || !this.#root()) return;
		if (queuedMessage === undefined) armManagedRootForSkill(this.#root(), skillName);
		else this.#pending.set(queuedMessage, skillName);
	}

	/** Feed every session event: arms on a pending invocation's delivery, forgets ones taken off the queue. */
	observe(event: { type: string; message?: unknown }): void {
		if (this.#pending.size === 0) return;
		if (event.type === "message_end") {
			for (const [message, skillName] of this.#pending) {
				if (message !== event.message) continue;
				this.#pending.delete(message);
				armManagedRootForSkill(this.#root(), skillName);
				return;
			}
			return;
		}
		if (event.type !== "agent_end") return;
		// A run ended: whatever it delivered was recorded; a pending message no longer queued was removed.
		for (const message of this.#pending.keys()) if (!this.#isQueued(message)) this.#pending.delete(message);
	}
}

const claims = new Map<string, Set<number>>();

function claimKey(binding: ManagedPhaseBinding): string {
	return [binding.cwd, binding.path, String(binding.phase), binding.digest].join("\0");
}

/** Ordinals of `binding` not yet claimed, in plan order. */
export function unclaimedRows(binding: ManagedPhaseBinding): number[] {
	const claimed = claims.get(claimKey(binding));
	return claimed ? binding.ordinals.filter(ordinal => !claimed.has(ordinal)) : [...binding.ordinals];
}

/** Mark `rows` of `binding` claimed, as the journal restored them after a restart or reopening. */
export function restoreClaimedRows(binding: ManagedPhaseBinding, rows: readonly number[]): void {
	if (rows.length === 0) return;
	const key = claimKey(binding);
	let claimed = claims.get(key);
	if (!claimed) {
		claimed = new Set();
		claims.set(key, claimed);
	}
	for (const ordinal of rows) claimed.add(ordinal);
}

/** Forget every claim of `binding`'s phase (it ended). */
export function clearClaimedRows(binding: ManagedPhaseBinding): void {
	claims.delete(claimKey(binding));
}

/** Release `rows` of `binding` claimed by an item that never spent (refused, discarded or aborted before it ran). */
export function releaseRows(binding: ManagedPhaseBinding, rows: readonly number[]): void {
	const claimed = claims.get(claimKey(binding));
	if (claimed) for (const ordinal of rows) claimed.delete(ordinal);
}

/**
 * Claim the rows of one batch: each item's rows ascending and adjacent, and all of them together
 * the next outstanding rows in plan order. Returns the release for a batch refused before spend,
 * or a reason the claim is invalid.
 */
export function claimRows(
	binding: ManagedPhaseBinding,
	itemRows: readonly (readonly number[])[],
): (() => void) | string {
	const requested = itemRows.flat();
	if (requested.length === 0) return () => {};
	for (const rows of itemRows) {
		for (let index = 1; index < rows.length; index++) {
			if (rows[index] !== rows[index - 1]! + 1) {
				return `rows ${JSON.stringify(rows)} are not adjacent; one item may only take consecutive rows`;
			}
		}
	}
	const outstanding = unclaimedRows(binding);
	const expected = outstanding.slice(0, requested.length);
	if (requested.length > outstanding.length || requested.some((ordinal, index) => ordinal !== expected[index])) {
		return outstanding.length === 0
			? `every row of ${binding.path} phase ${binding.phase} is already claimed`
			: `rows must be claimed in order; the next outstanding rows are ${JSON.stringify(expected.length > 0 ? expected : outstanding.slice(0, 1))}`;
	}
	const key = claimKey(binding);
	let claimed = claims.get(key);
	if (!claimed) {
		claimed = new Set();
		claims.set(key, claimed);
	}
	for (const ordinal of requested) claimed.add(ordinal);
	return () => {
		for (const ordinal of requested) claimed.delete(ordinal);
	};
}
