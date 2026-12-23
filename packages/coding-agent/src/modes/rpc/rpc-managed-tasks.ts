/** Private execution-root RPC. The wrapped native task tool still owns discovery, approvals and execution. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isAmbientKeyLockEnv, isRecord } from "@oh-my-pi/pi-utils";
import { type CommitRequest, commitSelection } from "../../commit/selective/apply";
import { draftFor } from "../../commit/selective/prelude-definition";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { MAIN_AGENT_ID } from "../../registry/agent-registry";
import type { AgentSession } from "../../session/agent-session";
import { executeBeginPlanPhase } from "../../task/managed/begin-plan-phase";
import { assertNoRouteTrailer, commitManagedPhase } from "../../task/managed/commit-gate";
import { executeEndPlanPhase } from "../../task/managed/end-plan-phase";
import { ManagedRoutingError } from "../../task/managed/policy";
import type { ManagedRoot } from "../../task/managed/roots";
import { isTaskToolDetails, type SingleResult } from "../../task/task-details";
import type {
	RpcManagedPlanArmingProof,
	RpcManagedPlanPhaseCommand,
	RpcManagedPlanPhaseResult,
	RpcManagedTaskCommand,
	RpcManagedTaskKey,
	RpcManagedTaskParams,
	RpcManagedTaskResult,
} from "./rpc-types";

const MAX_TASKS = 8;
const MAX_INPUT_BYTES = 128 * 1024;
const MAX_PLAN_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
// Leave room for JSON escaping within one RPC frame. Full output is paged by native child id.
const MAX_ITEM_CHARS = 12 * 1024;
const MAX_RESULT_BYTES = 768 * 1024;
const RESULT_RECEIPT = "managed-task-result";
const PLAN_ARMING_PROOF_SUFFIX = ".plan-phase.json";
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const exact = (value: Record<string, unknown>, keys: string[]) =>
	Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const onlyKeys = (value: Record<string, unknown>, allowedKeys: ReadonlySet<string>) =>
	Object.keys(value).every(key => allowedKeys.has(key));
const isPositiveSafeInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isSha256Hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// Never expose `replaces`, `continuation`, or `rebind` to the caller/model.
const ALLOWED_ITEM_KEYS = new Set(["agent", "effort", "isolated", "model", "rows", "solutionSpace", "task", "taskClass"]);
const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "max"]);
const ALLOWED_PROOF_KEYS = new Set([
	"canonicalCheckout",
	"planPath",
	"phase",
	"planTextHash",
	"managedTasks",
	"root",
	"chatId",
	"generation",
	"nativeSessionId",
	"origin",
]);
const ALLOWED_BEGIN_KEYS = new Set(["type", "id", "action", "handle", "planPath", "phase", "planTextHash"]);
const ALLOWED_COMMIT_KEYS = new Set([
	"type",
	"id",
	"action",
	"handle",
	"subject",
	"planPath",
	"phase",
	"body",
	"fixes",
	"paths",
	"noVerify",
	"allowEmpty",
]);
const ALLOWED_END_KEYS = new Set(["type", "id", "action", "handle"]);
const ALLOWED_REBIND_KEYS = new Set(["type", "id", "handle", "planPath", "phase", "confirmPreviousExited", "planTextHash"]);

function gitWorktreeRoot(cwd: string): string {
	try {
		const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
			timeout: 3_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (top.length > 0) return fs.realpathSync(top);
	} catch {
		// Non-git directory: fall back to the real path of cwd.
	}
	return fs.realpathSync(cwd);
}

const isCanonicalPlanPath = (value: unknown): value is string =>
	nonempty(value) &&
	!value.includes("\0") &&
	!value.includes("\\") &&
	!value.startsWith("/") &&
	value !== "." &&
	value !== ".." &&
	!value.startsWith("../") &&
	path.posix.normalize(value) === value;

const isStrictlyAscendingRows = (value: unknown): value is number[] =>
	Array.isArray(value) &&
	value.length > 0 &&
	value.every((row, index) => isPositiveSafeInt(row) && (index === 0 || row > value[index - 1]!));

/** Match the host's sortedKeys/withoutEscapingSlashes encoding only for the admitted vocabulary. */
function digestOf(params: unknown): string {
	if (
		!isRecord(params) || !exact(params, ["context", "tasks"]) || !nonempty(params.context) ||
		!Array.isArray(params.tasks) || !params.tasks.length || params.tasks.length > MAX_TASKS
	) throw new Error("Invalid managed task batch.");
	for (const item of params.tasks) {
		const hasRows = item && isRecord(item) && item.rows !== undefined;
		if (
			!isRecord(item) ||
			!onlyKeys(item, ALLOWED_ITEM_KEYS) ||
			!nonempty(item.agent) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(item.agent) ||
			!nonempty(item.solutionSpace) || !nonempty(item.task) ||
			(item.isolated !== undefined && typeof item.isolated !== "boolean") ||
			(item.rows !== undefined && !isStrictlyAscendingRows(item.rows)) ||
			(item.taskClass !== undefined && !nonempty(item.taskClass)) ||
			(item.model !== undefined && !nonempty(item.model)) ||
			(item.effort !== undefined && (typeof item.effort !== "string" || !ALLOWED_EFFORTS.has(item.effort))) ||
			(item.taskClass !== undefined && item.model !== undefined) ||
			(hasRows && (item.taskClass !== undefined || item.model !== undefined || item.effort !== undefined))
		) throw new Error("Invalid managed task item.");
	}
	const bytes = JSON.stringify(params, [
		"agent",
		"context",
		"effort",
		"isolated",
		"model",
		"rows",
		"solutionSpace",
		"task",
		"taskClass",
		"tasks",
	]);
	if (Buffer.byteLength(bytes) > MAX_INPUT_BYTES) throw new Error("Managed task batch is too large.");
	return sha256(bytes);
}

function readPrivateBytes(file: string, maxBytes: number): Buffer {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > maxBytes)
			throw new Error("Expected a private managed task record.");
		return fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function readPrivate(file: string): string {
	return readPrivateBytes(file, MAX_RESULT_BYTES).toString("utf8");
}

function readPlanBytes(checkoutRoot: string, planPath: string): Buffer {
	const planAbs = path.resolve(checkoutRoot, planPath);
	const realPlan = fs.realpathSync(planAbs);
	const prefix = checkoutRoot.endsWith(path.sep) ? checkoutRoot : `${checkoutRoot}${path.sep}`;
	if (!realPlan.startsWith(prefix)) throw new ManagedRoutingError("Plan path escapes canonical checkout.");
	const fd = fs.openSync(realPlan, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_PLAN_BYTES) {
			throw new ManagedRoutingError("Plan file is unreadable or too large.");
		}
		return fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Exclusive creation is the no-replay boundary across processes. A torn write blocks reuse. */
function record(file: string, bytes: string): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST" && readPrivate(file) === bytes) return false;
		throw error;
	}
	try {
		fs.writeFileSync(fd, bytes);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	return true;
}

// Startup dialogs, negotiation, and host_exec replies are handled by rpc-mode before/outside this gate.
const allowed = {
	get_state: true,
	set_event_filter: true,
	get_background_work: true,
	get_session_lease: true,
	set_subagent_subscription: true,
	get_subagents: true,
	get_subagent_messages: true,
	cancel_subagent: true,
	host_exec_reply: true,
};

type Receipt = RpcManagedTaskResult["results"][number];

interface ActiveLease {
	chatId: string;
	origin: string;
	nativeSessionId: string;
	generation: string;
	cwd: string;
}

/** One per authenticated connection (one per shard session), never installed on an ordinary v2 worker. */
export class RpcManagedTasks {
	readonly #active = new Map<string, { toolCallId: string; controller: AbortController }>();
	readonly #activePlanOps = new Map<string, AbortController>();
	readonly #lifecycle = new AbortController();
	readonly #session: AgentSession;
	readonly #root: ManagedRoot;
	readonly #file: string;
	#planPhaseTail: Promise<void> = Promise.resolve();
	#reported = false;
	#closed = false;

	private constructor(session: AgentSession, root: ManagedRoot, file: string) {
		this.#session = session;
		this.#root = root;
		this.#file = file;
	}

	/** Materialize a native journal before ready, without an assistant message or a model. */
	static async open(session: AgentSession, root: ManagedRoot): Promise<RpcManagedTasks> {
		const file = session.sessionFile;
		if (
			!root.executionOnly || !file || session.model || !isAmbientKeyLockEnv() || !cfgOffline.get(session.settings) ||
			session.messages.length ||
			!path.basename(file).endsWith(`_${session.sessionId}.jsonl`) || path.basename(path.dirname(file)) !== "managed" ||
			!root.nativeTask || session.getToolByName("task") !== root.nativeTask || !session.getToolForEvalBridge("task")
		) throw new Error("Managed execution requires a private native task root.");
		const manager = session.sessionManager;
		const entries = manager.getEntries();
		if (entries.some(entry => entry.type === "message" || entry.type === "custom_message")) {
			throw new Error("Managed execution requires an empty session without messages.");
		}
		if (!entries.some(entry => entry.type === "custom" && entry.customType === "managed-execution")) {
			manager.appendCustomEntry("managed-execution", { version: 1 });
		}
		await manager.ensureOnDisk();
		await manager.flush();
		fs.chmodSync(file, 0o600);
		return new RpcManagedTasks(session, root, file);
	}

	/** An unpaired peer that never reads back get_state cannot submit work. */
	stateReported(): void {
		this.#reported = true;
	}

	close(): void {
		this.#closed = true;
		this.#lifecycle.abort();
		for (const { controller } of this.#active.values()) controller.abort();
		for (const controller of this.#activePlanOps.values()) controller.abort();
	}

	/** Admission is synchronous and durable. Long approvals, commits, and execution never delay the response. */
	handle(frame: unknown, output: (frame: object) => void, track: (task: Promise<void>) => void): boolean {
		if (!isRecord(frame) || typeof frame.type !== "string" || Object.hasOwn(allowed, frame.type)) return false;
		const response = { id: frame.id, command: frame.type, type: "response" };
		if (frame.type === "managed_plan_phase" || frame.type === "rebind_managed_plan_phase") {
			try {
				if (this.#closed || !this.#reported || !nonempty(frame.id)) {
					throw new ManagedRoutingError("Managed plan phase rejected: worker is not paired or is closed.");
				}
				if (frame.handle !== undefined && (typeof frame.handle !== "string" || !/^[a-f0-9]{64}$/.test(frame.handle))) {
					throw new ManagedRoutingError("Invalid managed plan phase handle.");
				}
				const run =
					frame.type === "managed_plan_phase"
						? this.#preparePlanPhase(frame)
						: this.#prepareRebindPlanPhase(frame);
				const opKey = typeof frame.handle === "string" ? frame.handle : frame.id;
				if (this.#activePlanOps.has(opKey)) {
					throw new ManagedRoutingError("A plan phase operation with this handle is already active.");
				}
				const opController = new AbortController();
				this.#activePlanOps.set(opKey, opController);
				const signal = AbortSignal.any([this.#lifecycle.signal, opController.signal]);
				track(
					this.#serializePlanPhase(async () => {
						try {
							signal.throwIfAborted();
							const data = await run(signal);
							output({ ...response, success: true, data });
						} catch (error) {
							const message = signal.aborted
								? "Managed plan phase was cancelled."
								: error instanceof ManagedRoutingError
									? error.message
									: "Managed plan phase rejected. Check arming proof, active lease, and phase state.";
							output({ ...response, success: false, error: message });
						} finally {
							if (this.#activePlanOps.get(opKey) === opController) this.#activePlanOps.delete(opKey);
						}
					}),
				);
			} catch (error) {
				const message =
					error instanceof ManagedRoutingError
						? error.message
						: "Managed plan phase rejected. Check arming proof, active lease, and phase state.";
				output({ ...response, success: false, error: message });
			}
			return true;
		}
		try {
			const start = frame.type === "start_managed_task";
			if (
				this.#closed || !this.#reported || (!start && frame.type !== "cancel_managed_task") ||
				!exact(frame, start ? ["type", "id", "handle", "toolCallId", "params"] : ["type", "id", "handle", "toolCallId"]) ||
				!nonempty(frame.id) || typeof frame.handle !== "string" || !/^[a-f0-9]{64}$/.test(frame.handle) ||
				typeof frame.toolCallId !== "string" || !/^call_[A-Za-z0-9_-]{1,256}$/.test(frame.toolCallId)
			) throw new Error("Invalid host request.");
			const key = { toolCallId: frame.toolCallId, handle: frame.handle };
			const run = this.#admit(frame as unknown as RpcManagedTaskCommand, key);
			output({ ...response, success: true, data: key });
			if (run) track(run().then(output));
		} catch {
			output({ ...response, success: false, error: "Managed task rejected. Check the live call and worker pairing." });
		}
		return true;
	}

	#serializePlanPhase(work: () => Promise<void>): Promise<void> {
		const next = this.#planPhaseTail.then(work, work);
		this.#planPhaseTail = next.catch(() => {});
		return next;
	}

	#makeScopeChecker(cwd: string, expectedNativeSessionId?: string): () => ActiveLease {
		const file = this.#file;
		const session = this.#session;
		const chat = path.dirname(path.dirname(file));
		const chatId = path.basename(chat);
		const index = path.join(chat, "..", "..", "sessions.json");
		let device: bigint | undefined;
		let revision: bigint | undefined;
		let inode: bigint | undefined;
		let cached: ActiveLease | undefined;
		return () => {
			if (
				this.#closed || session.model || !isAmbientKeyLockEnv() || !cfgOffline.get(session.settings) ||
				session.sessionFile !== file || session.sessionManager.getCwd() !== cwd
			) throw new ManagedRoutingError("Managed task scope changed.");
			// An approval, hook, policy call, or commit lock may suspend while the host revokes the attachment.
			const fd = fs.openSync(index, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
			let stat: fs.BigIntStats;
			let rows: Array<Record<string, unknown>>;
			try {
				stat = fs.fstatSync(fd, { bigint: true });
				if (cached && stat.dev === device && stat.ctimeNs === revision && stat.ino === inode) return cached;
				if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n) || stat.size > MAX_INDEX_BYTES)
					throw new ManagedRoutingError("Invalid session index.");
				rows = JSON.parse(fs.readFileSync(fd, "utf8")) as Array<Record<string, unknown>>;
			} finally {
				fs.closeSync(fd);
			}
			const matches = rows.filter(row => row.id === chatId ||
				(expectedNativeSessionId !== undefined && row.acpSessionId === expectedNativeSessionId) ||
				(isRecord(row.managedExecution) && (row.managedExecution.root === session.sessionId || row.managedExecution.sessionFile === file)));
			const row = matches[0];
			const live = row?.managedExecution;
			let realRowCwd: string;
			let realCwd: string;
			if (!row || !nonempty(row.cwd)) throw new ManagedRoutingError("Inactive managed task lease.");
			try {
				realRowCwd = fs.realpathSync(fileURLToPath(row.cwd));
				realCwd = fs.realpathSync(cwd);
			} catch {
				throw new ManagedRoutingError("Inactive managed task lease.");
			}
			if (
				matches.length !== 1 || row.id !== chatId ||
				!nonempty(row.harnessId) || !row.harnessId.startsWith("acp:") ||
				!nonempty(row.acpSessionId) ||
				realRowCwd !== realCwd ||
				!isRecord(live) || !nonempty(live.origin) || row.harnessId !== `acp:${live.origin}` ||
				live.root !== session.sessionId || live.sessionFile !== file ||
				!nonempty(live.nativeSessionId) || row.acpSessionId !== live.nativeSessionId ||
				!nonempty(live.generation)
			) throw new ManagedRoutingError("Inactive managed task lease.");
			device = stat.dev;
			revision = stat.ctimeNs;
			inode = stat.ino;
			cached = {
				chatId,
				origin: live.origin,
				nativeSessionId: live.nativeSessionId,
				generation: live.generation,
				cwd,
			};
			return cached;
		};
	}

	#validateArmingProof(
		lease: ActiveLease,
		expected?: { planPath?: string; phase?: number; planTextHash?: string },
	): RpcManagedPlanArmingProof {
		const proofFile = `${this.#file}${PLAN_ARMING_PROOF_SUFFIX}`;
		let raw: string;
		try {
			raw = readPrivate(proofFile);
		} catch {
			throw new ManagedRoutingError("Missing or invalid host-written plan arming proof.");
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ManagedRoutingError("Malformed host-written plan arming proof.");
		}
		if (
			!isRecord(parsed) ||
			!onlyKeys(parsed, ALLOWED_PROOF_KEYS) ||
			!nonempty(parsed.canonicalCheckout) ||
			!isCanonicalPlanPath(parsed.planPath) ||
			!isPositiveSafeInt(parsed.phase) ||
			!isSha256Hex(parsed.planTextHash)
		) {
			throw new ManagedRoutingError("Malformed host-written plan arming proof.");
		}
		if (
			parsed.managedTasks !== 2 ||
			parsed.root !== this.#session.sessionId ||
			parsed.chatId !== lease.chatId ||
			parsed.generation !== lease.generation ||
			parsed.nativeSessionId !== lease.nativeSessionId ||
			parsed.origin !== lease.origin
		) {
			throw new ManagedRoutingError("Plan arming proof does not match this execution root lease.");
		}
		let realCheckout: string;
		let expectedCheckout: string;
		try {
			realCheckout = fs.realpathSync(parsed.canonicalCheckout);
			expectedCheckout = gitWorktreeRoot(lease.cwd);
		} catch {
			throw new ManagedRoutingError("Plan arming proof checkout does not match this workspace.");
		}
		if (realCheckout !== expectedCheckout) {
			throw new ManagedRoutingError("Plan arming proof checkout does not match this workspace.");
		}
		if (expected?.planPath !== undefined && expected.planPath !== parsed.planPath) {
			throw new ManagedRoutingError("Requested planPath does not match the host-armed plan.");
		}
		if (expected?.phase !== undefined && expected.phase !== parsed.phase) {
			throw new ManagedRoutingError("Requested phase does not match the host-armed phase.");
		}
		if (expected?.planTextHash !== undefined && expected.planTextHash !== parsed.planTextHash) {
			throw new ManagedRoutingError("Requested planTextHash does not match the host-armed proof.");
		}
		let planBytes: Buffer;
		try {
			planBytes = readPlanBytes(realCheckout, parsed.planPath);
		} catch (error) {
			if (error instanceof ManagedRoutingError) throw error;
			throw new ManagedRoutingError("Armed plan file could not be read.");
		}
		if (sha256(planBytes) !== parsed.planTextHash) {
			throw new ManagedRoutingError("Plan file text changed since the owner armed this phase.");
		}
		return parsed as unknown as RpcManagedPlanArmingProof;
	}

	#preparePlanPhase(frame: Record<string, unknown>): (signal: AbortSignal) => Promise<RpcManagedPlanPhaseResult> {
		const action = frame.action;
		if (action === "begin") {
			if (
				!onlyKeys(frame, ALLOWED_BEGIN_KEYS) ||
				!isCanonicalPlanPath(frame.planPath) ||
				!isPositiveSafeInt(frame.phase) ||
				(frame.planTextHash !== undefined && !isSha256Hex(frame.planTextHash))
			) throw new ManagedRoutingError("Invalid managed_plan_phase begin request.");
			const cmd = frame as unknown as Extract<RpcManagedPlanPhaseCommand, { type: "managed_plan_phase"; action: "begin" }>;
			return signal => this.#runBeginOrRebind(cmd.planPath, cmd.phase, cmd.planTextHash, false, signal);
		}
		if (action === "commit") {
			if (
				!onlyKeys(frame, ALLOWED_COMMIT_KEYS) ||
				!nonempty(frame.subject) ||
				(frame.planPath !== undefined && !isCanonicalPlanPath(frame.planPath)) ||
				(frame.phase !== undefined && !isPositiveSafeInt(frame.phase)) ||
				(frame.body !== undefined &&
					!(typeof frame.body === "string" || (Array.isArray(frame.body) && frame.body.every(line => typeof line === "string")))) ||
				(frame.fixes !== undefined &&
					!(Array.isArray(frame.fixes) && frame.fixes.every(ref => isPositiveSafeInt(ref) || nonempty(ref)))) ||
				(frame.paths !== undefined &&
					!(Array.isArray(frame.paths) && frame.paths.length > 0 && frame.paths.every(p => nonempty(p) && !p.includes("\0")))) ||
				(frame.noVerify !== undefined && typeof frame.noVerify !== "boolean") ||
				(frame.allowEmpty !== undefined && typeof frame.allowEmpty !== "boolean")
			) throw new ManagedRoutingError("Invalid managed_plan_phase commit request.");
			const cmd = frame as unknown as Extract<RpcManagedPlanPhaseCommand, { type: "managed_plan_phase"; action: "commit" }>;
			const request: CommitRequest = {
				subject: cmd.subject,
				...(cmd.body !== undefined ? { body: cmd.body } : {}),
				...(cmd.fixes !== undefined ? { fixes: cmd.fixes } : {}),
				...(cmd.noVerify !== undefined ? { noVerify: cmd.noVerify } : {}),
				...(cmd.allowEmpty !== undefined ? { allowEmpty: cmd.allowEmpty } : {}),
			};
			// Reject caller-authored Model-Route / Legacy-Route lines before reading drafts or locking Git.
			assertNoRouteTrailer(request);
			return signal => this.#runCommit(cmd, request, signal);
		}
		if (action === "end") {
			if (!onlyKeys(frame, ALLOWED_END_KEYS)) {
				throw new ManagedRoutingError("Invalid managed_plan_phase end request.");
			}
			return signal => this.#runEnd(signal);
		}
		throw new ManagedRoutingError("Invalid managed_plan_phase action.");
	}

	#prepareRebindPlanPhase(frame: Record<string, unknown>): (signal: AbortSignal) => Promise<RpcManagedPlanPhaseResult> {
		if (
			!onlyKeys(frame, ALLOWED_REBIND_KEYS) ||
			!isCanonicalPlanPath(frame.planPath) ||
			!isPositiveSafeInt(frame.phase) ||
			frame.confirmPreviousExited !== true ||
			(frame.planTextHash !== undefined && !isSha256Hex(frame.planTextHash))
		) {
			throw new ManagedRoutingError(
				"rebind_managed_plan_phase requires planPath, phase, and confirmPreviousExited: true.",
			);
		}
		const cmd = frame as unknown as Extract<RpcManagedPlanPhaseCommand, { type: "rebind_managed_plan_phase" }>;
		return signal => this.#runBeginOrRebind(cmd.planPath, cmd.phase, cmd.planTextHash, true, signal);
	}

	async #runBeginOrRebind(
		planPath: string,
		phase: number,
		planTextHash: string | undefined,
		rebind: boolean,
		signal: AbortSignal,
	): Promise<RpcManagedPlanPhaseResult> {
		const cwd = this.#session.sessionManager.getCwd();
		const checkScope = this.#makeScopeChecker(cwd);
		const lease = checkScope();
		const proof = this.#validateArmingProof(lease, { planPath, phase, planTextHash });
		const hadBinding = this.#root.bindings.has(cwd);
		this.#root.arm();
		const outcome = await executeBeginPlanPhase(
			this.#root,
			cwd,
			{ path: proof.planPath, phase: proof.phase, ...(rebind ? { rebind: true, confirmedExit: true } : {}) },
			signal,
		);
		try {
			checkScope();
		} catch (error) {
			if (!hadBinding) this.#root.unbindPhase(cwd);
			throw error;
		}
		await this.#root.journal.durable();
		return {
			action: rebind ? "rebind" : "begin",
			path: outcome.path,
			phase: outcome.phase,
			digest: outcome.digest,
			generation: outcome.generation,
			outstanding: outcome.outstanding,
			...(outcome.pause ? { paused: outcome.pause } : {}),
			legacy: outcome.legacy,
		};
	}

	async #runCommit(
		cmd: Extract<RpcManagedPlanPhaseCommand, { type: "managed_plan_phase"; action: "commit" }>,
		request: CommitRequest,
		signal: AbortSignal,
	): Promise<RpcManagedPlanPhaseResult> {
		const cwd = this.#session.sessionManager.getCwd();
		const checkScope = this.#makeScopeChecker(cwd);
		const lease = checkScope();
		const binding = this.#root.bindings.get(cwd);
		if (!binding) {
			throw new ManagedRoutingError("No plan phase is bound in this worktree. Begin the phase before committing.");
		}
		if (cmd.planPath !== undefined && cmd.planPath !== binding.path) {
			throw new ManagedRoutingError("Requested planPath does not match the bound phase.");
		}
		if (cmd.phase !== undefined && cmd.phase !== binding.phase) {
			throw new ManagedRoutingError("Requested phase does not match the bound phase.");
		}
		this.#validateArmingProof(lease, { planPath: binding.path, phase: binding.phase });
		const artifactsDir = this.#session.sessionManager.getArtifactsDir();
		if (!artifactsDir) {
			throw new ManagedRoutingError("This execution root keeps no change journal for selective commits.");
		}
		const draft = await draftFor({
			cwd,
			artifactsDir,
			agent: this.#session.getAgentId() ?? MAIN_AGENT_ID,
			signal,
		});
		if (cmd.paths !== undefined) draft.only(cmd.paths);
		checkScope();
		let trailers: string[] = [];
		const outcome = await commitManagedPhase({
			root: this.#root,
			binding,
			draft,
			request,
			signal,
			commit: gated => {
				signal.throwIfAborted();
				checkScope();
				trailers = [...(gated.trailers ?? [])];
				return commitSelection(draft, gated, { signal });
			},
		});
		await this.#root.journal.durable();
		return {
			action: "commit",
			sha: outcome.sha,
			subject: outcome.subject,
			paths: outcome.paths,
			parent: outcome.parent,
			trailers,
			indexNotes: outcome.indexNotes,
		};
	}

	async #runEnd(signal: AbortSignal): Promise<RpcManagedPlanPhaseResult> {
		const cwd = this.#session.sessionManager.getCwd();
		this.#makeScopeChecker(cwd)();
		const result = await executeEndPlanPhase(this.#root, signal);
		await this.#root.journal.durable();
		return { action: "end", ...result };
	}

	#admit(command: RpcManagedTaskCommand, key: RpcManagedTaskKey): (() => Promise<RpcManagedTaskResult>) | undefined {
		const { handle, toolCallId } = key;
		const active = this.#active.get(handle);
		const file = this.#file;
		const session = this.#session;
		const binding = `${file}.managed-${handle}.json`;
		const cancelled = `${binding}.cancelled`;
		if (command.type === "cancel_managed_task" && active?.toolCallId === toolCallId) {
			// Cancellation wins even after the host has removed the attachment from its index.
			active.controller.abort();
			record(cancelled, handle);
			return;
		}
		const activePlan = this.#activePlanOps.get(handle);
		if (command.type === "cancel_managed_task" && activePlan) {
			activePlan.abort();
			return;
		}
		const bytes = readPrivate(binding);
		const call: unknown = JSON.parse(bytes);
		const chat = path.dirname(path.dirname(file));
		if (
			!isRecord(call) || call.managedTasks !== 2 || typeof call.allowChatModelPins !== "boolean" ||
			(call.directParentEdited !== undefined && call.directParentEdited !== true) ||
			call.root !== session.sessionId || call.chatId !== path.basename(chat) ||
			!nonempty(call.origin) || !nonempty(call.nativeSessionId) || !nonempty(call.generation) ||
			!nonempty(call.turn) || !/^\d+$/.test(call.turn) || call.toolCallId !== toolCallId ||
			!nonempty(call.model) || !call.model.startsWith(`acp:${call.origin}/`) || !Array.isArray(call.authors) ||
			!call.authors.every(nonempty) || handle !== sha256(`${call.root}\0${call.generation}\0${toolCallId}`)
		) throw new Error("Unbound managed task.");
		const cwd = session.sessionManager.getCwd();
		const baseCheckScope = this.#makeScopeChecker(cwd, call.nativeSessionId);
		const checkScope = () => {
			if (readPrivate(binding) !== bytes) throw new Error("Managed task binding changed.");
			const lease = baseCheckScope();
			if (
				lease.chatId !== call.chatId ||
				lease.origin !== call.origin ||
				lease.nativeSessionId !== call.nativeSessionId ||
				lease.generation !== call.generation
			) throw new Error("Inactive managed task.");
		};
		checkScope();
		if (command.type === "cancel_managed_task") {
			record(cancelled, handle);
			return;
		}
		const { params } = command;
		const digest = digestOf(params);
		if (digest !== call.digest) throw new Error("Conflicting managed task.");
		const toolParams: RpcManagedTaskParams = {
			context: params.context,
			tasks: params.tasks.map(({ agent, task, solutionSpace, rows, isolated }) => ({
				agent,
				task,
				solutionSpace,
				...(rows !== undefined ? { rows } : {}),
				...(isolated !== undefined ? { isolated } : {}),
			})),
		};
		const toolDigest = digestOf(toolParams);
		const itemOverrides = params.tasks.map(task => ({
			...(task.taskClass !== undefined ? { taskClass: task.taskClass } : {}),
			...(task.model !== undefined ? { model: task.model } : {}),
			...(task.effort !== undefined ? { effort: task.effort } : {}),
		}));
		const agents = params.tasks.map(task => task.agent);
		const marker = JSON.stringify({ bindingDigest: sha256(bytes), digest, cwd, agents });
		const terminal = `${binding}.result`;
		const interrupted: RpcManagedTaskResult = { type: "managed_task_result", ...key, status: "interrupted", results: [] };
		if (!record(`${binding}.admitted`, marker)) {
			if (active) return;
			// Also covers an ACK lost across a restart. An orphaned admission is never a grant to retry.
			return async () => {
				try {
					const saved = readPrivate(terminal);
					const hash = sha256(saved);
					const proven = session.sessionManager.getEntries().some(entry =>
						entry.type === "custom" && entry.customType === RESULT_RECEIPT && isRecord(entry.data) &&
						entry.data.handle === handle && entry.data.hash === hash,
					);
					return proven ? JSON.parse(saved) as RpcManagedTaskResult : interrupted;
				} catch {
					return interrupted;
				}
			};
		}
		const controller = new AbortController();
		const check = () => {
			if (fs.existsSync(cancelled)) controller.abort();
			controller.signal.throwIfAborted();
			checkScope();
		};
		let consumed = false;
		const receipts = new Map<number, Receipt>();
		this.#active.set(handle, { toolCallId, controller });
		this.#root.tasks.set(handle, {
			origin: call.origin,
			digest,
			allowChatModelPins: call.allowChatModelPins,
			itemOverrides,
			check,
			consume: actual => {
				check();
				if (consumed || digestOf(actual) !== toolDigest) throw new Error("The admitted task changed or already ran.");
				consumed = true;
			},
			settled: item => {
				const receipt = this.#receipt(item, handle, digest);
				if (receipt && agents[item.index] === item.agent) receipts.set(item.index, receipt);
			},
		});
		return async () => {
			try {
				let result = await this.#execute(key, toolParams, controller.signal, receipts);
				if (controller.signal.aborted) result.status = "cancelled";
				else {
					try { checkScope(); } catch { result = interrupted; }
				}
				let encoded = JSON.stringify(result);
				if (Buffer.byteLength(encoded) > MAX_RESULT_BYTES) {
					result = interrupted;
					encoded = JSON.stringify(result);
				}
				session.sessionManager.appendCustomEntry(RESULT_RECEIPT, { handle, hash: sha256(encoded) });
				await this.#root.journal.durable();
				if (result.status === "completed") check();
				record(terminal, encoded);
				return result;
			} catch {
				return interrupted;
			} finally {
				this.#active.delete(handle);
				this.#root.tasks.delete(handle);
			}
		};
	}

	/** Only the native executor, after typed settlement, can supply a receipt. Never trust a tool_result hook. */
	#receipt(item: SingleResult, handle: string, digest: string): Receipt | undefined {
		const { id, index, agent, exitCode, output, managed, managedEvidence } = item;
		const grant = this.#root.children.get(id);
		const attempt = grant?.journalAttempt && this.#root.journal.attempt(grant.journalAttempt);
		const isNativeAgy = grant?.harness === "antigravity";
		if (
			!grant || !managed || !attempt || attempt.agentId !== id || attempt.call !== handle ||
			attempt.item !== String(index) || attempt.digest !== digest || attempt.state !== managed.state ||
			!managedEvidence?.sessionId || attempt.child !== managedEvidence.sessionId ||
			(managed.state === "verified" && (
				!attempt.spent || !grant.pool || !attempt.served || attempt.served.pool !== grant.pool ||
				(isNativeAgy
					? attempt.served.attestation !== "runtime-readback" || attempt.served.isFallback === true || attempt.served.rawStopReason !== "end_turn"
					: attempt.served.isFallback !== false) ||
				attempt.served.route !== managed.served?.route ||
				attempt.served.level !== managed.served?.level || exitCode !== 0 || !output.trim()
			))
		) return undefined;
		return {
			id, index, agent, exitCode, sessionId: managedEvidence.sessionId, managed: structuredClone(managed),
			// A cut through an emoji must not invalidate the entire Swift JSON frame.
			output: output.slice(0, MAX_ITEM_CHARS).toWellFormed(), truncated: item.truncated || output.length > MAX_ITEM_CHARS,
		};
	}

	async #execute(
		key: RpcManagedTaskKey,
		params: RpcManagedTaskParams,
		signal: AbortSignal,
		receipts: Map<number, Receipt>,
	): Promise<RpcManagedTaskResult> {
		const frame: RpcManagedTaskResult = { type: "managed_task_result", ...key, status: "failed", results: [] };
		const count = params.tasks.length;
		try {
			this.#root.tasks.get(key.handle)!.check();
			const tool = this.#session.getToolForEvalBridge("task");
			if (!tool || this.#session.getToolByName("task") !== this.#root.nativeTask) return frame;
			const result = await tool.execute(key.handle, params, signal);
			const details = result.details;
			frame.results = [...receipts.values()].sort((a, b) => a.index - b.index);
			if (frame.results.some(item => item.managed.state === "cancelled") ||
				(isTaskToolDetails(details) && details.results.some(item => item.aborted))) frame.status = "cancelled";
			else if (
				!result.isError && isTaskToolDetails(details) && details.results.length === count && receipts.size === count &&
				frame.results.every((item, i) => item.index === i && item.managed.state === "verified" && details.results[i]?.id === item.id)
			) frame.status = "completed";
		} catch {
			// Never forward a thrown tool, policy or filesystem error onto the control stream.
			frame.status = signal.aborted ? "cancelled" : "failed";
		}
		if (frame.status === "failed") frame.error = "No verified batch result. Check approval, available routes and worker evidence.";
		return frame;
	}
}
