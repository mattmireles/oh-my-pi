/**
 * Managed root sessions of this process (or worker thread) and their plan
 * state. A root is created when a main session starts with a policy command;
 * its spawn tree is every session whose `rootSessionId` names it, so a child
 * built by any entry (task, eval, workpool, Vibe, restore, revival) is found
 * managed even when that entry forgot to carry an authorization.
 *
 * The phase state of a root (armed flag, bound phases, attempts, commit intents) lives in its journal,
 * which persists in the root session's transcript. A row is claimed when the journal holds a
 * non-replaceable attempt for it or Borg reports it held (`begin_plan_phase`); between the claim of a
 * batch and its journaled attempts the batch's rows sit in an in-memory in-flight set.
 */
import * as path from "node:path";
import type { FileLockHandle } from "@oh-my-pi/pi-utils/file-lock";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { HostExecClient } from "../../modes/rpc/host-exec";
import type { RemoteChildGrant, RemoteChildOutcome } from "../../modes/rpc/remote-child";
import type { ToolSession } from "../../tools";
import { spawnRootSessionId } from "../root-session";
import type { SingleResult } from "../task-details";
import { type JournalStore, ManagedJournal, phaseKey, REBIND_REMEDY } from "./journal";
import { routingProtocol, type SubagentPolicy, subagentPolicyBlocked } from "./policy-argv";
import { type ManagedRefusalCategory, ManagedRoutingError } from "./policy";
import { type WritePolicy } from "../write-policy";
import type { HeldRow, ManagedPhaseBinding, ManagedRouteAuthorization } from "./types";

/** Live state of one managed root. */
export class ManagedRoot {
	/** Only a dedicated paired RPC launch may admit host calls. */
	readonly executionOnly: boolean;
	/** Host-configured interactive chat model pin toggle (false for unattended runs). */
	readonly allowChatModelPins: boolean;
	/** Enforced write posture from the trusted `--write-policy` launch flag. */
	readonly writePolicy: WritePolicy;
	/** Session-scoped host-execution bridge for native Antigravity subagents (enabled on protocol 2 roots). */
	hostExec?: HostExecClient;
	nativeTask?: object;
	/** Tool session of an execution-only root, for the one child another Mac's parent granted. */
	toolSession?: ToolSession;
	/** Set once the host offers other Macs; stays set, so a reconnect never changes the task tool's schema. */
	remoteOffered = false;
	/** Stops listening for messages to finished children on other Macs, by child id. */
	readonly remoteReceivers = new Map<string, () => void>();
	/** Pending ends of grants whose cancel grace ran out, by attempt id, until that attempt settles (`./remote-child`). */
	readonly lateRemoteEnds = new Map<string, Promise<RemoteChildOutcome>>();
	/** Active only between exclusive admission and terminal settlement in rpc-managed-tasks. */
	readonly tasks = new Map<string, {
		origin: string;
		digest: string;
		allowChatModelPins: boolean;
		itemOverrides?: ReadonlyArray<{ taskClass?: string; model?: string; effort?: "low" | "medium" | "high" | "max" }>;
		/** The parent on another Mac already decided this child: its exact scope, in place of a dispatch. */
		grant?: RemoteChildGrant;
		/** Original images the host attached to the batch; every item receives them. */
		images?: ImageContent[];
		check(): void;
		consume(params: unknown): void;
		settled(result: SingleResult): void;
		/** The item's first provider request may be out. */
		dispatched?(): void;
		/** The batch was refused before any item ran; only the fixed category crosses to the host. */
		refused(category: ManagedRefusalCategory): void;
	}>();
	/** The trusted launch value: the policy command's argv, or the host's managed-blocked reason. */
	readonly policy: SubagentPolicy;
	readonly protocol: 1 | 2;
	/** Every session id this root has held; a child spawned before `/new` still names the old one. */
	readonly #ids = new Set<string>();
	#currentId: (() => string | undefined) | undefined;
	/** Durable record of this root's armed state, bound phases, attempts and commit consumption (persisted once a session store attaches). */
	readonly journal = new ManagedJournal();
	/** Worktrees whose bound phase this root has confirmed with the policy since its session was attached. */
	readonly #confirmed = new Set<string>();
	/** Rows of each phase in flight: claimed by a batch whose attempts are not journaled yet. */
	readonly #inflight = new Map<string, Set<number>>();
	/** What Borg reported holding for each bound phase at its last `begin_plan_phase`. */
	readonly #held = new Map<string, readonly HeldRow[]>();
	/** Commit locks held by commits in flight; released with the root. */
	readonly #leases = new Set<FileLockHandle>();
	/** Aborts of the running children of journaled attempts: a child on another thread cannot read the journal. */
	readonly #revocations = new Map<string, AbortController>();
	/** Latest authorization of each child agent, for reauthorizing its follow-up work. */
	readonly children = new Map<string, ManagedRouteAuthorization>();

	constructor(
		policy: SubagentPolicy,
		executionOnly = false,
		allowChatModelPins = false,
		writePolicy: WritePolicy = "read-write",
	) {
		this.policy = policy;
		this.protocol = routingProtocol(policy);
		if (executionOnly && (this.protocol !== 2 || "blocked" in policy))
			throw new ManagedRoutingError("Managed tasks require a live protocol 2 policy.");
		this.executionOnly = executionOnly;
		this.allowChatModelPins = !executionOnly && allowChatModelPins;
		this.writePolicy = writePolicy;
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

	/**
	 * Stop answering for any session (the root session ended). A commit lock an in-flight commit holds is
	 * NOT released here: only that commit's own `finally` (or the process dying, which the kernel handles)
	 * releases it, so a contender can never reconcile an intent whose writer is still running.
	 */
	detach(): void {
		roots.delete(this);
		for (const stop of this.remoteReceivers.values()) stop();
		this.remoteReceivers.clear();
	}

	/** Test seam: what a dying process does to its commit locks (the kernel drops them). */
	dropLeasesForProcessDeath(): void {
		for (const lease of this.#leases) lease.release();
		this.#leases.clear();
	}

	/**
	 * Signal that aborts the child of journal attempt `id` once the phase ends (`end_plan_phase`) or a
	 * rebind replaces it. The send gate reads the journal on this thread; a child placed on a worker
	 * thread has no view of it, so it is stopped through this signal instead.
	 */
	revocation(id: string): AbortSignal {
		if (this.journal.attemptRevoked(id, this.protocol === 2))
			return AbortSignal.abort(new ManagedRoutingError("The plan phase ended."));
		let controller = this.#revocations.get(id);
		if (!controller) {
			controller = new AbortController();
			this.#revocations.set(id, controller);
		}
		return controller.signal;
	}

	/** The child of attempt `id` finished: its revocation signal is no longer needed. */
	forgetRevocation(id: string): void {
		this.#revocations.delete(id);
	}

	/** Abort the children of the journal attempts `ids` (their phase ended). */
	revoke(ids: readonly string[]): void {
		for (const id of ids) {
			this.#revocations.get(id)?.abort(new ManagedRoutingError("The plan phase ended."));
			this.#revocations.delete(id);
		}
	}

	/** The bound phase per worktree. */
	get bindings(): ReadonlyMap<string, ManagedPhaseBinding> {
		return this.journal.bindings;
	}

	/** Whether a phase commit lock or pending consumption intent is active for this root. */
	hasActivePhaseCommit(): boolean {
		if (this.#leases.size > 0) return true;
		for (const binding of this.journal.bindings.values()) {
			if (this.journal.pendingIntent(binding)) return true;
		}
		return false;
	}

	/** An admitted user invocation of a plan-executing skill armed this root, and nothing has disarmed it. */
	get armed(): boolean {
		return this.journal.armed;
	}

	arm(): void {
		this.journal.setArmed(true);
	}

	disarm(): void {
		this.journal.setArmed(false);
	}

	/**
	 * Move this root onto another session transcript (`/new`, switching sessions): the journal folds
	 * that transcript's entries, so session A's armed state, phases, attempts and intents never reach
	 * B's file, and every phase B's journal records must be confirmed with the policy again.
	 */
	attachSession(store: JournalStore): void {
		this.#confirmed.clear();
		this.#inflight.clear();
		this.#held.clear();
		this.journal.attach(store);
	}

	/** Record `binding` as bound and confirmed with the policy, with the rows the policy reported held. */
	bindPhase(binding: ManagedPhaseBinding, held: readonly HeldRow[]): void {
		this.journal.bind(binding);
		this.#confirmed.add(binding.cwd);
		this.#held.set(phaseKey(binding), held);
	}

	/** Forget the phase bound in `cwd` (consumed or ended), with its in-memory claims. */
	unbindPhase(cwd: string): void {
		const binding = this.journal.bindings.get(cwd);
		if (binding) {
			this.#inflight.delete(phaseKey(binding));
			this.#held.delete(phaseKey(binding));
		}
		this.#confirmed.delete(cwd);
		this.journal.unbind(cwd);
	}

	/** Record a direct parent edit in `cwd`'s bound phase, if any. */
	markCoordinatorEdited(cwd: string): void {
		const binding = this.journal.bindings.get(cwd);
		if (binding) this.journal.markCoordinatorEdited(binding);
	}

	/** Record a direct parent edit affecting `filePath` against any bound phase whose worktree contains it. */
	markCoordinatorEditedForPath(filePath: string, fallbackCwd: string): void {
		const resolved = path.resolve(fallbackCwd, filePath);
		for (const binding of this.journal.bindings.values()) {
			const rootDir = path.resolve(binding.cwd);
			const prefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
			if (resolved === rootDir || resolved.startsWith(prefix)) {
				this.journal.markCoordinatorEdited(binding);
			}
		}
	}

	/** Whether direct parent edits were recorded during `binding`'s phase. */
	coordinatorEdited(binding: ManagedPhaseBinding): boolean {
		return this.journal.coordinatorEdited(binding);
	}

	/**
	 * Why the phase bound in `cwd` cannot be used yet: it was restored from the session journal and the
	 * policy has not confirmed it (its held rows and generation are unknown), so row work and phase
	 * commits are refused until `begin_plan_phase` binds it again.
	 */
	restoreProblem(cwd: string): string | undefined {
		const binding = this.journal.bindings.get(cwd);
		if (!binding || this.#confirmed.has(cwd)) return undefined;
		return `Phase ${binding.phase} of ${binding.path} was restored from the session journal and is not confirmed with the routing policy yet. Call begin_plan_phase(path, phase) to resume it before row work or a phase commit.`;
	}

	/** Hold a commit lock until it is released or the root detaches. */
	holdLease(lease: FileLockHandle): () => void {
		this.#leases.add(lease);
		return () => {
			this.#leases.delete(lease);
			lease.release();
		};
	}

	/**
	 * Rows of `binding` the policy holds live that no attempt in this journal owns (a dead worker's, or
	 * another session's), as the last `begin_plan_phase` learned them.
	 */
	rowsHeldElsewhere(binding: ManagedPhaseBinding): number[] {
		return (
			(this.#held.get(phaseKey(binding)) ?? [])
				// Only the running attempt that owns this exact hold makes it ours; a historical attempt of the row does not.
				.filter(row => row.state === "live" && !this.journal.ownsLiveHold(row.hold))
				.map(row => row.ordinal)
		);
	}

	/** Why new work on `rows` must wait (an unknown attempt, or a live hold nothing here owns), or undefined. */
	pauseReason(binding: ManagedPhaseBinding, rows: readonly number[]): string | undefined {
		const journaled = this.journal.pauseReason(binding, rows);
		if (journaled) return journaled;
		const elsewhere = this.rowsHeldElsewhere(binding).filter(ordinal => rows.includes(ordinal));
		return elsewhere.length > 0
			? `row${elsewhere.length === 1 ? "" : "s"} ${elsewhere.join(", ")} of this phase ${elsewhere.length === 1 ? "is" : "are"} held live by the routing policy for a worker that is not running here; ${REBIND_REMEDY}`
			: undefined;
	}

	/** Ordinals of `binding` not yet claimed, in plan order. */
	unclaimedRows(binding: ManagedPhaseBinding): number[] {
		const key = phaseKey(binding);
		const inflight = this.#inflight.get(key);
		const claimed = new Set(this.journal.restore(binding).claimed);
		// The journal decides every row it has an attempt for; the policy's hold decides the rest.
		for (const row of this.#held.get(key) ?? []) {
			if ((row.state === "live" || row.state === "spent") && !this.journal.recordsHold(row.hold)) {
				claimed.add(row.ordinal);
			}
		}
		return binding.ordinals.filter(ordinal => !claimed.has(ordinal) && !inflight?.has(ordinal));
	}

	/** Give back `rows` of `binding` claimed by an item that never spent (refused, discarded or aborted before it ran). */
	releaseRows(binding: ManagedPhaseBinding, rows: readonly number[]): void {
		if (this.protocol === 2 && this.bindings.get(binding.cwd)?.generation !== binding.generation) return;
		const inflight = this.#inflight.get(phaseKey(binding));
		if (inflight) for (const ordinal of rows) inflight.delete(ordinal);
	}

	/**
	 * Claim the rows of one batch: each item's rows ascending and adjacent, and all of them together
	 * the next outstanding rows in plan order. Returns the release for a batch refused before spend,
	 * or a reason the claim is invalid.
	 */
	claimRows(binding: ManagedPhaseBinding, itemRows: readonly (readonly number[])[]): (() => void) | string {
		const requested = itemRows.flat();
		if (requested.length === 0) return () => {};
		for (const rows of itemRows) {
			for (let index = 1; index < rows.length; index++) {
				if (rows[index] !== rows[index - 1]! + 1) {
					return `rows ${JSON.stringify(rows)} are not adjacent; one item may only take consecutive rows`;
				}
			}
		}
		const outstanding = this.unclaimedRows(binding);
		const expected = outstanding.slice(0, requested.length);
		if (requested.length > outstanding.length || requested.some((ordinal, index) => ordinal !== expected[index])) {
			return outstanding.length === 0
				? `every row of ${binding.path} phase ${binding.phase} is already claimed`
				: `rows must be claimed in order; the next outstanding rows are ${JSON.stringify(expected.length > 0 ? expected : outstanding.slice(0, 1))}`;
		}
		const key = phaseKey(binding);
		let inflight = this.#inflight.get(key);
		if (!inflight) {
			inflight = new Set();
			this.#inflight.set(key, inflight);
		}
		for (const ordinal of requested) inflight.add(ordinal);
		return () => this.releaseRows(binding, requested);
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
	executionOnly?: boolean;
	allowChatModelPins?: true;
	hasHostExec?: true;
	writePolicy?: WritePolicy;
}

type WorkerHostExecFactory = (rootSessionId: string) => HostExecClient | undefined;
let workerHostExecFactory: WorkerHostExecFactory | undefined;

/** Installed by `thread/executor-routing.ts` so adopted worker roots can proxy `hostExec` to main. */
export function setWorkerHostExecFactory(factory: WorkerHostExecFactory | undefined): void {
	workerHostExecFactory = factory;
}

export function managedRootSnapshot(rootSessionId: string | undefined): ManagedRootSnapshot | undefined {
	const root = managedRootById(rootSessionId);
	return root && rootSessionId !== undefined
		? {
				rootSessionId,
				policy: root.policy,
				...(root.executionOnly ? { executionOnly: true } : {}),
				...(root.allowChatModelPins ? { allowChatModelPins: true as const } : {}),
				...(root.hostExec?.isEnabled ? { hasHostExec: true as const } : {}),
				...(root.writePolicy !== "read-write" ? { writePolicy: root.writePolicy } : {}),
			}
		: undefined;
}

/** Register a main-thread root in this worker, once per root id. */
export function adoptManagedRoot(snapshot: ManagedRootSnapshot): void {
	const existing = managedRootById(snapshot.rootSessionId);
	if (existing) {
		if (snapshot.hasHostExec && !existing.hostExec) {
			existing.hostExec = workerHostExecFactory?.(snapshot.rootSessionId);
		}
		return;
	}
	const adopted = new ManagedRoot(
		snapshot.policy,
		snapshot.executionOnly,
		snapshot.allowChatModelPins === true,
		snapshot.writePolicy ?? "read-write",
	);
	if (snapshot.hasHostExec) {
		adopted.hostExec = workerHostExecFactory?.(snapshot.rootSessionId);
	}
	adopted.adoptId(snapshot.rootSessionId);
}

/** Skills whose admitted user invocation arms plan execution on a managed root. */
const PLAN_EXECUTION_SKILLS: Readonly<Record<string, true>> = {
	"execute-plan": true,
	"execute-plan-hardcore": true,
	"execute-plan-lite": true,
};

/**
 * Arm `root` for a delivered user invocation of `skillName` (RPC skill metadata, never message
 * text): until `begin_plan_phase` binds a phase, its row work and phase commits are refused.
 */
export function armManagedRootForSkill(root: ManagedRoot | undefined, skillName: string): void {
	if (root && Object.hasOwn(PLAN_EXECUTION_SKILLS, skillName)) root.arm();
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
