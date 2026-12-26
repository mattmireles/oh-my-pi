/**
 * Target end of `remoteChild: 1` (Borg Plan 080G): one execution-only root (`--managed-tasks 2`) runs
 * one child a parent on another Mac was already authorized to run, and that child's revivals.
 *
 * The root prepares nothing and decides nothing. Its host prepared the worktree at the granted commit
 * (`repo.start`), obtained the memory admission and wrote the grant beside this root's journal:
 * `<sessionFile>.remote-<digest>.json`, 0600, `{"digest","grant","host","repository"}`, where host and
 * repository are the target host's own statement of what it is. A start without that file, with other
 * bytes, for another commit, or past its expiry is refused before any provider request.
 *
 * Everything else is the ordinary managed path: the batch barrier proves a live local offer for the
 * exact route (`authorizeGrantedChild`), the native executor runs the parent's role, and the send gate
 * re-checks this admission before every request. The routing policy is never called: the parent holds
 * the reservation and settles it once from the outcome this file returns.
 *
 * Frames (`id` answered by `{type:"response"}` for commands; admission only):
 * - in `start_remote_child {digest, grant, payload, attachments}`, `cancel_remote_child {requestKey}`;
 * - out `remote_child_event {digest, state:"admitted", admission}`,
 *   `remote_child_event {digest, state:"started", sessionId}`, `remote_child_result {digest, outcome}`.
 *
 * Replays never run twice: the `.admitted` record is exclusive, and a repeated start returns the saved
 * outcome, or `interrupted` when the process that owned it died.
 *
 * Caller: `./rpc-mode`. Host twin: BorgMac `OmpKit/OmpRemoteChild.swift`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { runSubagentFollowUpTurn } from "../../task/executor";
import { finishManagedSpawn, type PreparedManagedSpawn } from "../../task/managed/dispatch";
import { NATIVE_AGY_READ_ONLY_ROLES } from "../../task/managed/offers";
import type { ManagedRoot } from "../../task/managed/roots";
import { type ManagedRouteAuthorization, SPECIALIST_AGENTS } from "../../task/managed/types";
import { isReadOnlyAgent } from "../../task/read-only-policy";
import { cfgTaskPendingJobs } from "../../task/settings";
import {
	prepareManagedSubagents,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "../../task/structured-subagent";
import type { SingleResult } from "../../task/task-details";
import type { AgentDefinition } from "../../task/types";
import { captureDeltaPatch, captureIsolationBaseline, getRepoRoot, type WorktreeBaseline } from "../../task/worktree";
import { writePolicyRank } from "../../task/write-policy";
import {
	parseRemoteChildGrant,
	parseRemoteChildImages,
	parseRemoteChildPayload,
	REMOTE_CHILD_LIMITS,
	type RemoteChildAdmission,
	type RemoteChildGrant,
	type RemoteChildImage,
	type RemoteChildOutcome,
	type RemoteChildPayload,
	remoteChildDigest,
} from "./remote-child";
import { readPrivate, record } from "./rpc-managed-tasks";

/** Allowed lead of the parent's clock over this Mac's. */
const CLOCK_SKEW_MS = 60_000;
/** How long late cleanup may keep writing before the child's changes count as uncapturable. */
const CLEANUP_DEADLINE_MS = 60_000;
const MAX_ERROR_CHARS = 4_000;
const RESULT_RECEIPT = "remote-child-result";

/** Grant fields a revival must repeat exactly; only its turn (generation, prompt, expiry) is new. */
const IDENTITY_FIELDS = [
	"requestKey",
	"root",
	"childId",
	"agent",
	"host",
	"repository",
	"base",
	"subdir",
	"harness",
	"route",
	"level",
	"readOnly",
	"writePolicy",
] as const satisfies readonly (keyof RemoteChildGrant)[];

type Output = (frame: object) => void;

interface GrantedChild {
	grant: RemoteChildGrant;
	/** Native session and role of the child, once its first turn ran. */
	sessionId?: string;
	agent?: AgentDefinition;
	outputSchema?: RemoteChildPayload["outputSchema"];
}

interface ActiveTurn {
	digest: string;
	requestKey: string;
	controller: AbortController;
}

const messageOf = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS).toWellFormed();

/** `text` with every spelling of the parent's repository root replaced by this Mac's worktree. */
function relocate(text: string, sourceRoots: readonly string[], repoRoot: string): string {
	let moved = text;
	for (const root of sourceRoots) {
		const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		// `/w/Borg` must not match inside `/w/Borg-private`, `/w/Borg.wiki` or `/private/w/Borg`. Case is
		// ignored because the parent's file system ignores it.
		moved = moved.replace(new RegExp(`(?<![\\w.-])${escaped}(?![\\w-]|\\.\\w)`, "gi"), () => repoRoot);
	}
	return moved;
}

/** One per execution-only connection, beside `RpcManagedTasks`. */
export class RpcRemoteChildren {
	readonly #session: AgentSession;
	readonly #root: ManagedRoot;
	readonly #file: string;
	readonly #lifecycle = new AbortController();
	#child: GrantedChild | undefined;
	#active: ActiveTurn | undefined;
	#reported = false;

	constructor(session: AgentSession, root: ManagedRoot) {
		const file = session.sessionFile;
		if (!root.executionOnly || !file) throw new Error("A granted child needs a private execution root.");
		this.#session = session;
		this.#root = root;
		this.#file = file;
	}

	/** A host that never read `get_state` back is not paired and cannot start work. */
	stateReported(): void {
		this.#reported = true;
	}

	close(): void {
		this.#lifecycle.abort();
	}

	handle(frame: unknown, output: Output, track: (task: Promise<void>) => void): boolean {
		if (!isRecord(frame) || (frame.type !== "start_remote_child" && frame.type !== "cancel_remote_child"))
			return false;
		const response = { id: frame.id, command: frame.type, type: "response" };
		try {
			if (this.#lifecycle.signal.aborted || !this.#reported || typeof frame.id !== "string" || !frame.id)
				throw new Error("This worker is not paired or is closing.");
			if (frame.type === "cancel_remote_child") {
				this.#cancel(frame.requestKey);
				output({ ...response, success: true });
				return true;
			}
			const run = this.#admit(frame, output);
			output({ ...response, success: true, data: { digest: frame.digest } });
			if (run) track(run());
		} catch (error) {
			output({ ...response, success: false, error: messageOf(error) });
		}
		return true;
	}

	#cancelledFile(requestKey: string): string {
		return `${this.#file}.remote-${requestKey}.cancelled`;
	}

	/** Durable before it is answered, so a start still in flight is refused too. */
	#cancel(requestKey: unknown): void {
		if (typeof requestKey !== "string" || !/^[a-f0-9-]{36}$/.test(requestKey))
			throw new Error("Invalid request key.");
		record(this.#cancelledFile(requestKey), requestKey);
		if (this.#active?.requestKey === requestKey) this.#active.controller.abort();
	}

	/** Validate and durably claim one grant. Synchronous, so two starts can never both pass. */
	#admit(frame: Record<string, unknown>, output: Output): (() => Promise<void>) | undefined {
		const { digest } = frame;
		const grant = parseRemoteChildGrant(frame.grant, digest);
		if (!grant || typeof digest !== "string") throw new Error("The grant is malformed or does not match its digest.");
		const payload = parseRemoteChildPayload(frame.payload, grant);
		const images = parseRemoteChildImages(frame.attachments, grant);
		if (!payload || !images) throw new Error("The payload or images are not the ones this grant names.");
		const binding = `${this.#file}.remote-${digest}.json`;
		const bytes = readPrivate(binding);
		const bound: unknown = JSON.parse(bytes);
		if (
			!isRecord(bound) ||
			Object.keys(bound).length !== 4 ||
			bound.digest !== digest ||
			bound.grant !== frame.grant ||
			bound.host !== grant.host ||
			bound.repository !== grant.repository
		)
			throw new Error("This Mac's host did not accept this grant.");
		if (this.#active?.digest === digest) return undefined;
		const terminal = `${binding}.result`;
		if (fs.existsSync(`${binding}.admitted`)) return this.#replay(digest, terminal, output);
		if (this.#active) throw new Error("This worker is already running a granted turn.");
		const now = Date.now();
		if (grant.expiresAt <= now || grant.expiresAt > now + REMOTE_CHILD_LIMITS.admissionMs + CLOCK_SKEW_MS)
			throw new Error("The grant has expired or is dated too far ahead.");
		if (fs.existsSync(this.#cancelledFile(grant.requestKey))) throw new Error("This child was already cancelled.");
		const agent = this.#role(grant, payload);
		if (writePolicyRank(this.#root.writePolicy) < writePolicyRank(grant.writePolicy))
			throw new Error("This worker is less restricted than the grant allows.");
		const previous = this.#child;
		if (grant.generation === 1 ? previous !== undefined : !this.#continues(previous, grant))
			throw new Error("The grant does not continue the child this worker holds.");
		if (!record(`${binding}.admitted`, digest)) throw new Error("This grant was already used.");
		const controller = new AbortController();
		const active: ActiveTurn = { digest, requestKey: grant.requestKey, controller };
		this.#active = active;
		this.#child = { ...previous, grant };
		const check = () => {
			if (fs.existsSync(this.#cancelledFile(grant.requestKey))) controller.abort();
			controller.signal.throwIfAborted();
			this.#lifecycle.signal.throwIfAborted();
			if (this.#session.sessionFile !== this.#file || readPrivate(binding) !== bytes)
				throw new Error("The host withdrew this grant.");
		};
		return async () => {
			let outcome: RemoteChildOutcome;
			try {
				outcome = await this.#run(digest, grant, payload, images, agent, active, check, output);
			} catch (error) {
				// Only the barrier and the checks before it throw; once a turn starts, `#run` returns its proof.
				outcome = controller.signal.aborted
					? { status: "cancelled", spendPossible: false, error: "Cancelled before it started." }
					: { status: "failed", spendPossible: false, error: messageOf(error) };
			}
			try {
				const saved = JSON.stringify(outcome);
				this.#session.sessionManager.appendCustomEntry(RESULT_RECEIPT, { digest, hash: remoteChildDigest(saved) });
				await this.#root.journal.durable();
				record(terminal, saved);
			} catch {
				// The live reply below still carries the proof; only a later replay reads `interrupted`.
			}
			this.#root.tasks.delete(digest);
			if (this.#active === active) this.#active = undefined;
			output({ type: "remote_child_result", digest, outcome });
		};
	}

	/** A start sent again after a lost reply: its recorded end, never a second run. */
	#replay(digest: string, terminal: string, output: Output): () => Promise<void> {
		return async () => {
			let outcome: RemoteChildOutcome = {
				status: "interrupted",
				spendPossible: true,
				error: "The worker stopped before it recorded how this child ended.",
			};
			try {
				const saved = readPrivate(terminal, REMOTE_CHILD_LIMITS.patchBytes * 4);
				const hash = remoteChildDigest(saved);
				const proven = this.#session.sessionManager
					.getEntries()
					.some(
						entry =>
							entry.type === "custom" &&
							entry.customType === RESULT_RECEIPT &&
							isRecord(entry.data) &&
							entry.data.digest === digest &&
							entry.data.hash === hash,
					);
				if (proven) outcome = JSON.parse(saved) as RemoteChildOutcome;
			} catch {
				// No readable record: interrupted.
			}
			output({ type: "remote_child_result", digest, outcome });
		};
	}

	#continues(previous: GrantedChild | undefined, grant: RemoteChildGrant): boolean {
		if (!previous?.sessionId || !previous.agent) return false;
		const last = previous.grant;
		return (
			grant.generation === last.generation + 1 &&
			grant.attachments.length === 0 &&
			IDENTITY_FIELDS.every(field => grant[field] === last[field]) &&
			JSON.stringify(grant.tools) === JSON.stringify(last.tools)
		);
	}

	/** The parent's role with exactly the granted tools; it cannot delegate further. */
	#role(grant: RemoteChildGrant, payload: RemoteChildPayload): AgentDefinition {
		if (Object.hasOwn(SPECIALIST_AGENTS, grant.agent)) throw new Error(`${grant.agent} needs its parent's Mac.`);
		const agent: AgentDefinition = { ...payload.agent, ...(grant.tools ? { tools: grant.tools } : {}) };
		const nativeReader = agent.source === "bundled" && NATIVE_AGY_READ_ONLY_ROLES.has(agent.name);
		if (grant.readOnly && !isReadOnlyAgent(agent) && !nativeReader)
			throw new Error("A read-only grant cannot carry tools that write.");
		return agent;
	}

	async #run(
		digest: string,
		grant: RemoteChildGrant,
		payload: RemoteChildPayload,
		images: RemoteChildImage[],
		agent: AgentDefinition,
		active: ActiveTurn,
		check: () => void,
		output: Output,
	): Promise<RemoteChildOutcome> {
		const session = this.#root.toolSession;
		if (!session) throw new Error("This worker has no tool session.");
		check();
		const repoRoot = fs.realpathSync.native(await getRepoRoot(session.cwd));
		if (path.relative(repoRoot, fs.realpathSync.native(session.cwd)).split(path.sep).join("/") !== grant.subdir)
			throw new Error("This worker is not in the granted directory.");
		const baseline = await captureIsolationBaseline(repoRoot, repoRoot);
		const { root } = baseline;
		if (
			grant.generation === 1 &&
			(root.headCommit !== grant.base || root.staged || root.unstaged || root.untracked.length > 0)
		)
			throw new Error(`The prepared worktree is not a clean checkout of ${grant.base}.`);
		// A handed-off shell job would keep editing after the changes were captured, with no parent here to own it.
		cfgTaskPendingJobs.override(session.settings, "block");

		const move = (text: string) => relocate(text, payload.sourceRoots, repoRoot);
		const signal = AbortSignal.any([active.controller.signal, this.#lifecycle.signal]);
		let deferred: Promise<void> | undefined;
		const request: StructuredSubagentRequest = {
			session,
			invocationKind: "task",
			agent: agent.name,
			assignment: move(payload.assignment),
			...(payload.context === undefined ? {} : { context: move(payload.context) }),
			...(payload.steps === undefined ? {} : { steps: payload.steps.map(move) }),
			...(payload.solutionSpace === undefined ? {} : { solutionSpace: payload.solutionSpace }),
			...(payload.outputSchema === undefined
				? { structured: false }
				: { outputSchema: payload.outputSchema.schema, schemaMode: payload.outputSchema.mode }),
			identity: { id: grant.childId },
			parentToolCallId: digest,
			images: images.map(({ mimeType, data }) => ({ type: "image" as const, mimeType, data })),
			enableIrc: false,
			enableLsp: payload.enableLsp,
			keepAlive: true,
			...(grant.maxRuntimeMs === undefined ? {} : { maxRuntimeMs: grant.maxRuntimeMs }),
			granted: {
				agent,
				...(payload.plan ? { plan: { path: payload.plan.path, content: move(payload.plan.content) } } : {}),
				onCleanupDeferred: completion => {
					deferred = completion;
				},
			},
			signal,
		};
		const progress: { attemptId?: string; started?: true } = {};
		const dispatched = () => {
			const sessionId = progress.attemptId && this.#root.journal.attempt(progress.attemptId)?.child;
			if (progress.started || !sessionId) return;
			progress.started = true;
			output({ type: "remote_child_event", digest, state: "started", sessionId });
		};
		this.#root.tasks.set(digest, {
			origin: "omp",
			digest,
			allowChatModelPins: false,
			grant,
			check,
			consume: () => {
				throw new Error("A granted child does not come from a task call.");
			},
			settled: () => {},
			refused: () => {},
			dispatched,
		});
		const [prepared] = await prepareManagedSubagents({
			root: this.#root,
			session,
			call: digest,
			specs: [{ item: grant.item, request }],
			signal,
		});
		if (prepared?.authorization.kind !== "route" || !prepared.attempt)
			throw new Error("This worker produced no authorization.");
		const { authorization } = prepared;
		const attemptId = prepared.attempt.id;
		progress.attemptId = attemptId;
		const admission: RemoteChildAdmission = {
			route: authorization.route,
			...(authorization.level ? { level: authorization.level } : {}),
			pool: authorization.pool,
		};
		output({ type: "remote_child_event", digest, state: "admitted", admission });

		let result: SingleResult | undefined;
		let failure: string | undefined;
		try {
			result =
				grant.generation === 1
					? (await runStructuredSubagent({ ...request, managed: prepared })).result
					: await this.#revive(request, prepared, authorization, payload, dispatched);
		} catch (error) {
			result = error instanceof StructuredSubagentError ? error.result : undefined;
			failure = messageOf(error);
		}
		const attempt = this.#root.journal.attempt(attemptId);
		const sessionId = attempt?.child;
		const spendPossible = attempt?.spent === true;
		if (sessionId && this.#child) {
			this.#child.sessionId ??= sessionId;
			this.#child.agent ??= agent;
			this.#child.outputSchema ??= payload.outputSchema;
		}
		const aborted = result?.aborted === true || active.controller.signal.aborted;
		const outcome: RemoteChildOutcome = {
			status: aborted
				? "cancelled"
				: result?.exitCode === 0 && result.error === undefined && failure === undefined
					? "completed"
					: "failed",
			spendPossible,
			...(sessionId ? { sessionId } : {}),
			admission,
			...this.#evidence(result),
		};
		const error = failure ?? result?.error;
		if (error !== undefined) outcome.error = error.slice(0, MAX_ERROR_CHARS).toWellFormed() || "The child failed.";
		if (!grant.readOnly && spendPossible && !aborted)
			await this.#captureChanges(outcome, repoRoot, baseline, deferred);
		return outcome;
	}

	#evidence(result: SingleResult | undefined): Partial<RemoteChildOutcome> {
		if (!result) return {};
		const { managedEvidence, usage, output, structuredOutput } = result;
		const text = output.slice(0, REMOTE_CHILD_LIMITS.outputBytes).toWellFormed();
		return {
			output: text,
			truncated: result.truncated || text.length < output.length,
			requests: result.requests,
			tokens: Math.max(0, Math.trunc(result.tokens)),
			...(managedEvidence ? { served: managedEvidence.served } : {}),
			...(managedEvidence?.configuredRoute ? { configuredRoute: managedEvidence.configuredRoute } : {}),
			...(usage
				? {
						usage: {
							input: usage.input,
							output: usage.output,
							cacheRead: usage.cacheRead,
							cacheWrite: usage.cacheWrite,
						},
					}
				: {}),
			...(structuredOutput ? { structuredOutput } : {}),
		};
	}

	/**
	 * Read what this turn changed into `outcome`. Work that cannot be read or is too large stays in this
	 * worktree and turns a success into a failure that says so: the parent must never apply part of it.
	 */
	async #captureChanges(
		outcome: RemoteChildOutcome,
		repoRoot: string,
		baseline: WorktreeBaseline,
		deferred: Promise<void> | undefined,
	): Promise<void> {
		try {
			if (deferred) {
				const { promise: late, resolve } = Promise.withResolvers<"late">();
				const timer = setTimeout(() => resolve("late"), CLEANUP_DEADLINE_MS);
				const ended = await Promise.race([deferred.then(() => "ended" as const), late]);
				clearTimeout(timer);
				if (ended === "late") throw new Error("its background work did not stop");
			}
			const { rootPatch, nestedPatches } = await captureDeltaPatch(repoRoot, baseline);
			let bytes = Buffer.byteLength(rootPatch);
			for (const nested of nestedPatches) bytes += Buffer.byteLength(nested.patch);
			if (bytes > REMOTE_CHILD_LIMITS.patchBytes) throw new Error(`they are ${bytes} bytes, too large to send`);
			outcome.patch = rootPatch;
			outcome.nestedPatches = nestedPatches;
		} catch (error) {
			if (outcome.status === "completed") outcome.status = "failed";
			outcome.error = [outcome.error, `Its changes stay in ${repoRoot} on this Mac: ${messageOf(error)}.`]
				.filter(Boolean)
				.join(" ");
		}
	}

	/** One more turn of the child this root already ran, on its own transcript. */
	async #revive(
		request: StructuredSubagentRequest,
		prepared: PreparedManagedSpawn,
		authorization: ManagedRouteAuthorization,
		payload: RemoteChildPayload,
		dispatched: () => void,
	): Promise<SingleResult> {
		const { journal } = this.#root;
		const { grant, sessionId, agent, outputSchema } = this.#child!;
		const attempt = prepared.attempt!;
		let result: SingleResult | undefined;
		let failure: string | undefined;
		try {
			await journal.assignChild(attempt.id, grant.childId, sessionId!);
			// From here a request may be out: reviving the transcript and sending are one step for the caller.
			journal.markSpent(attempt.id);
			dispatched();
			result = await runSubagentFollowUpTurn({
				id: grant.childId,
				agent: agent!,
				message: request.assignment,
				managedAuthorization: authorization,
				...(outputSchema && payload.outputSchema
					? {
							outputSchema: outputSchema.schema,
							outputSchemaMode: outputSchema.mode,
							outputSchemaSource: "caller" as const,
						}
					: {}),
				signal: request.signal,
				eventBus: request.session.eventBus,
				subagentEventBus: request.session.subagentEventBus,
				artifactsDir: this.#file.slice(0, -6),
				...(grant.maxRuntimeMs === undefined ? {} : { maxRuntimeMs: grant.maxRuntimeMs }),
			});
			return result;
		} catch (error) {
			failure = messageOf(error);
			throw error;
		} finally {
			await finishManagedSpawn(prepared, { spendPossible: true, result, ...(failure ? { failure } : {}) }).catch(
				() => undefined,
			);
		}
	}
}
