/** Private execution-root RPC. The wrapped native task tool still owns discovery, approvals and execution. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isAmbientKeyLockEnv, isRecord } from "@oh-my-pi/pi-utils";
import { type CommitRequest, commitSelection } from "../../commit/selective/apply";
import { fileChangesWithGaps, revertFileChanges, type FileChangeWindow } from "../../commit/selective/file-history";
import { ChangeJournal, type ChangeRecord } from "../../commit/selective/journal";
import { draftFor } from "../../commit/selective/prelude-definition";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { MAIN_AGENT_ID } from "../../registry/agent-registry";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "../../session/agent-session";
import { executeBeginPlanPhase } from "../../task/managed/begin-plan-phase";
import { assertNoRouteTrailer, commitManagedPhase } from "../../task/managed/commit-gate";
import { executeEndPlanPhase } from "../../task/managed/end-plan-phase";
import { servedPoolProven } from "../../task/managed/evidence";
import { ManagedRoutingError, type ManagedRefusalCategory } from "../../task/managed/policy";
import type { ManagedRoot } from "../../task/managed/roots";
import { cfgTaskIsolationEnabled } from "../../task/settings";
import { isTaskToolDetails, type SingleResult } from "../../task/task-details";
import {
	strictReadOnlyViolation,
	unwrapQuarantinedHarnessId,
	WRITE_POLICIES,
	writePolicyRank,
	writePolicyRefusal,
	type WritePolicy,
} from "../../task/write-policy";
import { REMOTE_CHILD_IMAGE_MIMES, REMOTE_CHILD_LIMITS } from "./remote-child";
import type {
	RpcImportExternalFileChangesResult,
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
/** The only refusal wording a host sees: never the policy's, provider's or filesystem's own text. */
const REFUSAL_MESSAGES: Record<ManagedRefusalCategory, string> = {
	"policy-refused":
		"Managed routing refused: the routing policy declined this batch. Check task class, model tiers and subscription capacity.",
	"no-eligible-route":
		"Managed routing refused: no eligible route. Check sign-in, model permissions and the effort ceiling.",
	"policy-unavailable": "Managed routing refused: the routing policy could not be run.",
	"policy-answer-invalid": "Managed routing refused: the routing policy answer was invalid.",
	blocked: "Managed routing refused: routing is blocked for this session.",
	refused: "Managed routing refused this batch. Check approval, plan rows and available routes.",
};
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
const ALLOWED_ITEM_KEYS = new Set(["agent", "effort", "independent", "isolated", "model", "rows", "solutionSpace", "task", "taskClass"]);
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
const ALLOWED_IMPORT_EXTERNAL_KEYS = new Set(["type", "id", "checkout", "turnId", "diffs", "shellGaps"]);
const ALLOWED_GET_FILE_CHANGES_KEYS = new Set([
	"type",
	"id",
	"sinceMs",
	"untilMs",
	"agent",
	"path",
	"includeText",
	"turnId",
	"turnIds",
	"checkout",
]);
const ALLOWED_REVERT_FILE_CHANGES_KEYS = new Set([
	"type",
	"id",
	"sinceMs",
	"untilMs",
	"agent",
	"dryRun",
	"turnId",
	"turnIds",
	"checkout",
]);
const POSIX_PERM_MASK = 0o777;
const MAX_POSIX_MODE = 0o7777;
const MAX_GAP_SUMMARY_CHARS = 512;
const UNIFIED_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const GIT_DIFF_HEADER_RE = /^diff --git /;
const EXTERNAL_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

function isGitTrackedInCheckout(realCheckout: string, canonicalPath: string): boolean {
	try {
		const rel = path.relative(realCheckout, canonicalPath);
		if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
		execFileSync("git", ["-C", realCheckout, "ls-files", "--error-unmatch", "--", rel], {
			timeout: 3_000,
			stdio: ["ignore", "ignore", "ignore"],
		});
		return true;
	} catch {
		return false;
	}
}

function diffDedupKey(checkout: string, turnId: string, callId: string, diffIndex: number): string {
	return JSON.stringify([checkout, turnId, callId, diffIndex]);
}

function gapDedupKey(checkout: string, turnId: string, callId: string): string {
	return JSON.stringify([checkout, turnId, callId]);
}

function resolveCheckoutPath(
	rawCheckout: string,
	realCheckout: string,
	rawPath: string,
): { ok: true; canonicalPath: string; leafStat?: fs.Stats } | { ok: false; reason: string } {
	if (!nonempty(rawPath) || rawPath.includes("\0")) {
		return { ok: false, reason: "Missing or invalid file path." };
	}
	let rel: string | undefined;
	if (!path.isAbsolute(rawPath)) {
		rel = path.relative(realCheckout, path.resolve(realCheckout, rawPath));
	} else {
		const resolved = path.resolve(rawPath);
		if (resolved === realCheckout || resolved.startsWith(`${realCheckout}${path.sep}`)) {
			rel = path.relative(realCheckout, resolved);
		} else if (resolved === rawCheckout || resolved.startsWith(`${rawCheckout}${path.sep}`)) {
			rel = path.relative(rawCheckout, resolved);
		}
	}
	if (rel === undefined || rel === "" || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		return { ok: false, reason: "Path escapes checkout." };
	}
	const segments = rel.split(path.sep).filter(seg => seg.length > 0 && seg !== ".");
	if (segments.length === 0) return { ok: false, reason: "Path escapes checkout." };
	let current = realCheckout;
	let leafStat: fs.Stats | undefined;
	for (let i = 0; i < segments.length; i++) {
		current = path.join(current, segments[i]!);
		try {
			const stat = fs.lstatSync(current);
			if (stat.isSymbolicLink()) return { ok: false, reason: "Path is or traverses a symlink." };
			if (i < segments.length - 1 && !stat.isDirectory()) {
				return { ok: false, reason: "Parent path is not a directory." };
			}
			if (i === segments.length - 1) {
				if (!stat.isFile()) return { ok: false, reason: "Path is not a regular file." };
				leafStat = stat;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
			return { ok: false, reason: "Path could not be inspected." };
		}
	}
	return { ok: true, canonicalPath: path.join(realCheckout, ...segments), leafStat };
}

function readRegularUtf8NoFollow(file: string): { ok: true; text: string | null } | { ok: false; reason: string } {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return { ok: false, reason: "Path is not a regular file." };
		return { ok: true, text: EXTERNAL_UTF8.decode(fs.readFileSync(fd)) };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { ok: true, text: null };
		if (code === "ELOOP") return { ok: false, reason: "Path is or traverses a symlink." };
		return { ok: false, reason: "Path could not be read." };
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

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
			(item.independent !== undefined && typeof item.independent !== "boolean") ||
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
		"independent",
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

/** A host- or root-written record only this user can read. */
export function readPrivate(file: string, maxBytes = MAX_RESULT_BYTES): string {
	return readPrivateBytes(file, maxBytes).toString("utf8");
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

/**
 * Original images the host attached to a batch, in the order its binding lists their hashes. The binding is the
 * authority: extra, missing or altered bytes refuse the batch.
 */
function boundAttachments(attachments: unknown, bound: unknown): ImageContent[] {
	if (attachments === undefined && bound === undefined) return [];
	const { attachments: maxImages, attachmentBytes } = REMOTE_CHILD_LIMITS;
	if (
		!Array.isArray(attachments) || !Array.isArray(bound) || attachments.length !== bound.length ||
		attachments.length > maxImages
	) throw new Error("Managed task images do not match their binding.");
	return attachments.map((image, index) => {
		if (
			!isRecord(image) || !exact(image, ["mimeType", "data"]) || typeof image.data !== "string" ||
			typeof image.mimeType !== "string" || !REMOTE_CHILD_IMAGE_MIMES.has(image.mimeType) ||
			image.data.length > Math.ceil(attachmentBytes / 3) * 4 ||
			sha256(Buffer.from(image.data, "base64")) !== bound[index]
		) throw new Error("Managed task images do not match their binding.");
		return { type: "image", mimeType: image.mimeType, data: image.data };
	});
}

/** Exclusive creation is the no-replay boundary across processes. A torn write blocks reuse. */
export function record(file: string, bytes: string): boolean {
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
	#fileChangeTail: Promise<void> = Promise.resolve();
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
		if (root.writePolicy !== "read-only-strict") {
			cfgTaskIsolationEnabled.override(session.settings, true);
		}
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
		if (
			frame.type === "import_external_file_changes" ||
			frame.type === "get_file_changes" ||
			frame.type === "revert_file_changes"
		) {
			if (this.#closed || !this.#reported || !nonempty(frame.id)) {
				output({
					...response,
					success: false,
					error: "File change request rejected: worker is not paired or is closed.",
				});
				return true;
			}
			track(
				this.#serializeFileChanges(async () => {
					try {
						if (frame.type === "import_external_file_changes") {
							output({ ...response, success: true, data: await this.#handleImportExternalFileChanges(frame) });
						} else if (frame.type === "get_file_changes") {
							output({ ...response, success: true, data: await this.#handleGetFileChanges(frame) });
						} else {
							output({ ...response, success: true, data: await this.#handleRevertFileChanges(frame) });
						}
					} catch (error) {
						const message =
							error instanceof ManagedRoutingError
								? error.message
								: "File change request rejected. Check active lease, checkout, and parameters.";
						output({ ...response, success: false, error: message });
					}
				}),
			);
			return true;
		}
		try {
			const start = frame.type === "start_managed_task";
			if (
				this.#closed || !this.#reported || (!start && frame.type !== "cancel_managed_task") ||
				!exact(
					frame,
					start
						? ["type", "id", "handle", "toolCallId", "params", ...("attachments" in frame ? ["attachments"] : [])]
						: ["type", "id", "handle", "toolCallId"],
				) ||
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

	#serializeFileChanges(work: () => Promise<void>): Promise<void> {
		const next = this.#fileChangeTail.then(work, work);
		this.#fileChangeTail = next.catch(() => {});
		return next;
	}

	#parseFileChangeWindow(
		frame: Record<string, unknown>,
		cwd: string,
	): { window: FileChangeWindow; realCheckout?: string } {
		if (typeof frame.sinceMs !== "number" || !Number.isFinite(frame.sinceMs)) {
			throw new ManagedRoutingError("sinceMs must be a finite number.");
		}
		if (frame.untilMs !== undefined && (typeof frame.untilMs !== "number" || !Number.isFinite(frame.untilMs))) {
			throw new ManagedRoutingError("untilMs must be a finite number.");
		}
		if (frame.agent !== undefined && !nonempty(frame.agent)) {
			throw new ManagedRoutingError("agent must be a non-empty string.");
		}
		if (frame.turnId !== undefined && !nonempty(frame.turnId)) {
			throw new ManagedRoutingError("turnId must be a non-empty string.");
		}
		if (
			frame.turnIds !== undefined &&
			(!Array.isArray(frame.turnIds) || !frame.turnIds.every(item => nonempty(item)))
		) {
			throw new ManagedRoutingError("turnIds must be an array of non-empty strings.");
		}
		const activeRoot = gitWorktreeRoot(cwd);
		const wantsTurnFilter = frame.turnId !== undefined || frame.turnIds !== undefined;
		let realCheckout: string | undefined;
		if (frame.checkout !== undefined) {
			if (!nonempty(frame.checkout) || frame.checkout.includes("\0") || !path.isAbsolute(frame.checkout)) {
				throw new ManagedRoutingError("checkout must be a non-empty absolute path.");
			}
			try {
				realCheckout = fs.realpathSync(frame.checkout);
			} catch {
				throw new ManagedRoutingError("Checkout does not exist or cannot be resolved.");
			}
			if (realCheckout !== activeRoot) {
				throw new ManagedRoutingError("Checkout does not match the active execution root worktree.");
			}
		} else if (wantsTurnFilter || frame.type === "revert_file_changes") {
			realCheckout = activeRoot;
		}
		return {
			realCheckout,
			window: {
				sinceMs: frame.sinceMs,
				...(frame.untilMs !== undefined ? { untilMs: frame.untilMs } : {}),
				...(frame.agent !== undefined ? { agent: frame.agent } : {}),
				...(frame.turnId !== undefined ? { turnId: frame.turnId } : {}),
				...(frame.turnIds !== undefined ? { turnIds: frame.turnIds as string[] } : {}),
				...(realCheckout !== undefined ? { checkout: realCheckout } : {}),
			},
		};
	}

	async #handleGetFileChanges(frame: Record<string, unknown>) {
		if (!onlyKeys(frame, ALLOWED_GET_FILE_CHANGES_KEYS)) {
			throw new ManagedRoutingError("Invalid get_file_changes request.");
		}
		if (this.#closed || this.#session.sessionFile !== this.#file) {
			throw new ManagedRoutingError("Execution root session file mismatch.");
		}
		if (frame.path !== undefined && !nonempty(frame.path)) {
			throw new ManagedRoutingError("path must be a non-empty string.");
		}
		if (frame.includeText !== undefined && typeof frame.includeText !== "boolean") {
			throw new ManagedRoutingError("includeText must be a boolean.");
		}
		const cwd = this.#session.sessionManager.getCwd();
		this.#makeScopeChecker(cwd)();
		const { window } = this.#parseFileChangeWindow(frame, cwd);
		const dir = this.#session.sessionManager.getArtifactsDir();
		if (!dir) throw new ManagedRoutingError("This execution root keeps no change journal.");
		const { changes, gaps } = await fileChangesWithGaps(ChangeJournal.at(dir), {
			...window,
			...(frame.path !== undefined ? { path: frame.path } : {}),
			...(frame.includeText !== undefined ? { includeText: frame.includeText } : {}),
		});
		return gaps.length > 0 ? { changes, gaps } : { changes };
	}

	async #handleRevertFileChanges(frame: Record<string, unknown>) {
		if (this.#root.writePolicy === "read-only-strict") {
			throw new ManagedRoutingError(writePolicyRefusal(this.#root.writePolicy, "revert_file_changes"));
		}
		if (!onlyKeys(frame, ALLOWED_REVERT_FILE_CHANGES_KEYS)) {
			throw new ManagedRoutingError("Invalid revert_file_changes request.");
		}
		if (frame.dryRun !== undefined && typeof frame.dryRun !== "boolean") {
			throw new ManagedRoutingError("dryRun must be a boolean.");
		}
		const cwd = this.#session.sessionManager.getCwd();
		if (this.#closed || this.#session.sessionFile !== this.#file) {
			throw new ManagedRoutingError("Execution root session file mismatch.");
		}
		this.#makeScopeChecker(cwd)();
		const { window } = this.#parseFileChangeWindow(frame, cwd);
		const dir = this.#session.sessionManager.getArtifactsDir();
		if (!dir) throw new ManagedRoutingError("This execution root keeps no change journal.");
		return revertFileChanges(ChangeJournal.at(dir), {
			...window,
			...(frame.dryRun !== undefined ? { dryRun: frame.dryRun } : {}),
		});
	}

	async #handleImportExternalFileChanges(frame: Record<string, unknown>): Promise<RpcImportExternalFileChangesResult> {
		if (this.#root.writePolicy === "read-only-strict") {
			throw new ManagedRoutingError(writePolicyRefusal(this.#root.writePolicy, "import_external_file_changes"));
		}
		if (
			!onlyKeys(frame, ALLOWED_IMPORT_EXTERNAL_KEYS) ||
			!nonempty(frame.checkout) ||
			frame.checkout.includes("\0") ||
			!path.isAbsolute(frame.checkout) ||
			!nonempty(frame.turnId) ||
			frame.turnId.includes("\0") ||
			(frame.diffs !== undefined && !Array.isArray(frame.diffs)) ||
			(frame.shellGaps !== undefined && !Array.isArray(frame.shellGaps))
		) {
			throw new ManagedRoutingError("Invalid import_external_file_changes request.");
		}
		if (this.#closed || this.#session.sessionFile !== this.#file) {
			throw new ManagedRoutingError("Execution root session file mismatch.");
		}
		const cwd = this.#session.sessionManager.getCwd();
		const checkScope = this.#makeScopeChecker(cwd);
		checkScope();
		const rawCheckout = path.resolve(frame.checkout);
		let realCheckout: string;
		try {
			realCheckout = fs.realpathSync(rawCheckout);
			if (!fs.statSync(realCheckout).isDirectory()) {
				throw new ManagedRoutingError("Checkout is not a directory.");
			}
		} catch (error) {
			if (error instanceof ManagedRoutingError) throw error;
			throw new ManagedRoutingError("Checkout does not exist or cannot be resolved.");
		}
		if (realCheckout !== gitWorktreeRoot(cwd)) {
			throw new ManagedRoutingError("Checkout does not match the active execution root worktree.");
		}
		const dir = this.#session.sessionManager.getArtifactsDir();
		if (!dir) throw new ManagedRoutingError("This execution root keeps no change journal.");
		const journal = ChangeJournal.at(dir);
		const existing = await journal.read();
		const turnId = frame.turnId;
		const seenDiffKeys = new Set<string>();
		const seenGapKeys = new Set<string>();
		const changesByPath = new Map<string, ChangeRecord[]>();
		for (const record of existing) {
			if (record.type === "change") {
				const list = changesByPath.get(record.path);
				if (list) list.push(record);
				else changesByPath.set(record.path, [record]);
				if (record.checkout !== undefined && record.turnId !== undefined && record.callId !== undefined) {
					seenDiffKeys.add(diffDedupKey(record.checkout, record.turnId, record.callId, record.diffIndex ?? 0));
				}
			} else if (record.type === "shell_gap") {
				seenGapKeys.add(gapDedupKey(record.checkout, record.turnId, record.callId));
			}
		}
		const tipCache = new Map<string, { exists: boolean; after?: string | null }>();
		const currentTip = async (canonicalPath: string): Promise<{ exists: boolean; after?: string | null }> => {
			const cached = tipCache.get(canonicalPath);
			if (cached !== undefined) return cached;
			const chain = changesByPath.get(canonicalPath);
			if (!chain || chain.length === 0) {
				const empty = { exists: false };
				tipCache.set(canonicalPath, empty);
				return empty;
			}
			const writes = await journal.history(chain);
			const lastWrite = writes.at(-1);
			const lastRecord = chain.at(-1);
			const tip = lastWrite
				? { exists: true, after: lastWrite.after }
				: { exists: lastRecord !== undefined && lastRecord.sum !== undefined && lastRecord.sum !== "-" };
			tipCache.set(canonicalPath, tip);
			return tip;
		};

		const rejected: RpcImportExternalFileChangesResult["rejected"] = [];
		const rejectedCompletedGaps: Array<{ callId: string; summary: string }> = [];
		let imported = 0;
		let skippedDuplicates = 0;
		let gapsRecorded = 0;

		interface ValidCandidate {
			callId: string;
			diffIndex: number;
			canonicalPath: string;
			oldText: string | null;
			newText: string;
			mode?: number;
			dedupKey: string;
		}
		const candidates: ValidCandidate[] = [];
		const batchSeenKeys = new Set<string>();
		const rawDiffs = (frame.diffs ?? []) as unknown[];
		for (const item of rawDiffs) {
			if (!isRecord(item)) {
				rejected.push({ callId: "", reason: "Diff entry must be an object." });
				continue;
			}
			const callId = nonempty(item.callId) ? item.callId : "";
			const rawPath = typeof item.path === "string" ? item.path : undefined;
			const diffIdxForGap = typeof item.diffIndex === "number" && Number.isSafeInteger(item.diffIndex) && item.diffIndex >= 0 ? item.diffIndex : 0;
			const reject = (reason: string) => {
				rejected.push({ callId, ...(rawPath !== undefined ? { path: rawPath } : {}), reason });
				if (callId && item.status === "completed" && item.isReplay !== true) {
					rejectedCompletedGaps.push({
						callId: `${callId}#rejected-${diffIdxForGap}`,
						summary: `${rawPath ? `${path.basename(rawPath)}: ` : ""}${reason}`.slice(0, MAX_GAP_SUMMARY_CHARS),
					});
				}
			};
			if (!callId) {
				reject("Missing or empty callId.");
				continue;
			}
			if (item.status !== "completed") {
				reject(`Diff status must be completed (got ${String(item.status)}).`);
				continue;
			}
			if (item.isReplay !== undefined && typeof item.isReplay !== "boolean") {
				reject("isReplay must be a boolean.");
				continue;
			}
			if (item.isReplay === true) {
				reject("Replayed diffs are never imported.");
				continue;
			}
			const diffIndex = item.diffIndex ?? 0;
			if (typeof diffIndex !== "number" || !Number.isSafeInteger(diffIndex) || diffIndex < 0) {
				reject("diffIndex must be a non-negative integer.");
				continue;
			}
			const resolved = resolveCheckoutPath(rawCheckout, realCheckout, typeof item.path === "string" ? item.path : "");
			if (!resolved.ok) {
				reject(resolved.reason);
				continue;
			}
			const oldText = item.oldText;
			const newText = item.newText;
			if (!(oldText === null || typeof oldText === "string") || typeof newText !== "string") {
				reject("oldText must be string or null, and newText must be string.");
				continue;
			}
			if (oldText === newText) {
				reject("No-op diff: oldText equals newText.");
				continue;
			}
			if (item.wholeFile !== undefined && typeof item.wholeFile !== "boolean") {
				reject("wholeFile must be a boolean.");
				continue;
			}
			if (item.wholeFile === false) {
				reject("Hunk-only diff rejected (wholeFile is false).");
				continue;
			}
			if (
				UNIFIED_HUNK_HEADER_RE.test(newText) ||
				GIT_DIFF_HEADER_RE.test(newText) ||
				(oldText !== null && (UNIFIED_HUNK_HEADER_RE.test(oldText) || GIT_DIFF_HEADER_RE.test(oldText)))
			) {
				reject("Hunk-only or unified diff payload rejected.");
				continue;
			}
			let mode: number | undefined;
			if (item.mode !== undefined) {
				if (
					typeof item.mode !== "number" ||
					!Number.isInteger(item.mode) ||
					item.mode < 0 ||
					item.mode > MAX_POSIX_MODE
				) {
					reject("mode must be a valid POSIX permission integer.");
					continue;
				}
				mode = item.mode & POSIX_PERM_MASK;
			} else if (resolved.leafStat) {
				mode = resolved.leafStat.mode & POSIX_PERM_MASK;
			}
			if (item.atMs !== undefined && (typeof item.atMs !== "number" || !Number.isFinite(item.atMs) || item.atMs < 0)) {
				reject("atMs must be a finite non-negative number.");
				continue;
			}
			const key = diffDedupKey(realCheckout, turnId, callId, diffIndex);
			if (seenDiffKeys.has(key) || batchSeenKeys.has(key)) {
				skippedDuplicates++;
				continue;
			}
			batchSeenKeys.add(key);
			candidates.push({
				callId,
				diffIndex,
				canonicalPath: resolved.canonicalPath,
				oldText,
				newText,
				...(mode !== undefined ? { mode } : {}),
				dedupKey: key,
			});
		}

		// Check continuity against existing journal tips (and intra-batch chains), guard `oldText: null`
		// against pre-existing Git-tracked or mismatched disk files, and check the final candidate per path.
		const lastIndexByPath = new Map<string, number>();
		for (let i = 0; i < candidates.length; i++) {
			lastIndexByPath.set(candidates[i]!.canonicalPath, i);
		}
		checkScope();
		const accepted: ValidCandidate[] = [];
		const importNow = Date.now();
		for (let i = 0; i < candidates.length; i++) {
			const candidate = candidates[i]!;
			const tip = await currentTip(candidate.canonicalPath);
			const rejectCandidate = (reason: string) => {
				rejected.push({ callId: candidate.callId, path: candidate.canonicalPath, reason });
				rejectedCompletedGaps.push({
					callId: `${candidate.callId}#rejected-${candidate.diffIndex}`,
					summary: `${path.basename(candidate.canonicalPath)}: ${reason}`.slice(0, MAX_GAP_SUMMARY_CHARS),
				});
			};
			if (candidate.oldText === null) {
				if (tip.exists && tip.after !== null) {
					rejectCandidate("Create diff (oldText: null) rejected for a file that already has a non-null journal tip.");
					continue;
				}
				if (isGitTrackedInCheckout(realCheckout, candidate.canonicalPath)) {
					rejectCandidate("Create diff (oldText: null) rejected for an existing Git-tracked file.");
					continue;
				}
				const existingDisk = readRegularUtf8NoFollow(candidate.canonicalPath);
				if (!existingDisk.ok) {
					rejectCandidate(existingDisk.reason);
					continue;
				}
				if (existingDisk.text !== null && existingDisk.text !== candidate.newText) {
					rejectCandidate("Create diff (oldText: null) rejected because disk already holds different content.");
					continue;
				}
			} else if (tip.exists && tip.after !== undefined && candidate.oldText !== tip.after) {
				rejectCandidate("Stale or out-of-order diff: oldText does not match the journal tip.");
				continue;
			}
			if (lastIndexByPath.get(candidate.canonicalPath) === i) {
				const disk = readRegularUtf8NoFollow(candidate.canonicalPath);
				if (!disk.ok) {
					rejectCandidate(disk.reason);
					continue;
				}
				if (
					disk.text !== null &&
					candidate.newText.length > 0 &&
					disk.text !== candidate.newText &&
					candidate.newText.length < disk.text.length &&
					disk.text.includes(candidate.newText)
				) {
					rejectCandidate("Diff appears partial or hunk-only relative to disk content.");
					continue;
				}
			}
			tipCache.set(candidate.canonicalPath, { exists: true, after: candidate.newText });
			seenDiffKeys.add(candidate.dedupKey);
			accepted.push(candidate);
		}
		for (const candidate of accepted) {
			journal.recordChange({
				agent: MAIN_AGENT_ID,
				tool: "acp-edit",
				source: "external-acp",
				path: candidate.canonicalPath,
				before: candidate.oldText,
				after: candidate.newText,
				checkout: realCheckout,
				turnId,
				callId: candidate.callId,
				diffIndex: candidate.diffIndex,
				...(candidate.mode !== undefined ? { mode: candidate.mode } : {}),
				at: importNow,
			});
			imported++;
		}
		for (const gap of rejectedCompletedGaps) {
			const key = gapDedupKey(realCheckout, turnId, gap.callId);
			if (seenGapKeys.has(key)) continue;
			seenGapKeys.add(key);
			journal.recordShellGap({
				agent: MAIN_AGENT_ID,
				tool: "acp-edit",
				checkout: realCheckout,
				turnId,
				callId: gap.callId,
				summary: gap.summary,
				at: importNow,
			});
			gapsRecorded++;
		}

		const rawGaps = (frame.shellGaps ?? []) as unknown[];
		for (const item of rawGaps) {
			if (!isRecord(item)) {
				rejected.push({ callId: "", reason: "Shell gap entry must be an object." });
				continue;
			}
			const callId = nonempty(item.callId) ? item.callId : "";
			if (!callId) {
				rejected.push({ callId: "", reason: "Missing or empty shell gap callId." });
				continue;
			}
			if (item.status !== "completed") {
				rejected.push({ callId, reason: `Shell gap status must be completed (got ${String(item.status)}).` });
				continue;
			}
			if (item.isReplay !== undefined && typeof item.isReplay !== "boolean") {
				rejected.push({ callId, reason: "Shell gap isReplay must be a boolean." });
				continue;
			}
			if (item.isReplay === true) {
				rejected.push({ callId, reason: "Replayed shell gaps are never imported." });
				continue;
			}
			if (item.tool !== undefined && !nonempty(item.tool)) {
				rejected.push({ callId, reason: "Shell gap tool must be a non-empty string." });
				continue;
			}
			if (item.summary !== undefined && typeof item.summary !== "string") {
				rejected.push({ callId, reason: "Shell gap summary must be a string." });
				continue;
			}
			if (item.atMs !== undefined && (typeof item.atMs !== "number" || !Number.isFinite(item.atMs) || item.atMs < 0)) {
				rejected.push({ callId, reason: "Shell gap atMs must be a finite non-negative number." });
				continue;
			}
			const trimmedTool = typeof item.tool === "string" ? item.tool.trim() : "run_command";
			if (!trimmedTool) {
				rejected.push({ callId, reason: "Shell gap tool must be a non-empty string." });
				continue;
			}
			const key = gapDedupKey(realCheckout, turnId, callId);
			if (seenGapKeys.has(key)) {
				skippedDuplicates++;
				continue;
			}
			seenGapKeys.add(key);
			journal.recordShellGap({
				agent: MAIN_AGENT_ID,
				tool: trimmedTool,
				checkout: realCheckout,
				turnId,
				callId,
				...(typeof item.summary === "string" ? { summary: item.summary.slice(0, MAX_GAP_SUMMARY_CHARS) } : {}),
				at: importNow,
			});
			gapsRecorded++;
		}
		await journal.flush();
		return { imported, skippedDuplicates, gapsRecorded, rejected };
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
			const unwrappedHarness = nonempty(row.harnessId)
				? unwrapQuarantinedHarnessId(row.harnessId)
				: undefined;
			const rowWritePolicy = row.writePolicy;
			const declaredWritePolicy: WritePolicy | undefined =
				rowWritePolicy === undefined || rowWritePolicy === null
					? undefined
					: WRITE_POLICIES.find(candidate => candidate === rowWritePolicy);
			const invalidDeclaredWritePolicy =
				rowWritePolicy !== undefined && rowWritePolicy !== null && declaredWritePolicy === undefined;
			const rootRank = writePolicyRank(this.#root.writePolicy);
			const quarantineMismatch =
				invalidDeclaredWritePolicy ||
				(unwrappedHarness?.writePolicy !== undefined &&
					rootRank < writePolicyRank(unwrappedHarness.writePolicy)) ||
				(declaredWritePolicy !== undefined && rootRank < writePolicyRank(declaredWritePolicy));
			if (
				matches.length !== 1 || row.id !== chatId ||
				!unwrappedHarness || !unwrappedHarness.harnessId.startsWith("acp:") ||
				quarantineMismatch ||
				!nonempty(row.acpSessionId) ||
				realRowCwd !== realCwd ||
				!isRecord(live) || !nonempty(live.origin) || unwrappedHarness.harnessId !== `acp:${live.origin}` ||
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
			if (this.#root.writePolicy === "read-only-strict") {
				throw new ManagedRoutingError(writePolicyRefusal(this.#root.writePolicy, "begin_plan_phase"));
			}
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
			if (this.#root.writePolicy === "read-only-strict") {
				throw new ManagedRoutingError(writePolicyRefusal(this.#root.writePolicy, "commit"));
			}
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
			// `end` is cleanup/unlock-only (revokes attempts, unbinds phases, disarms root, settles holds; zero file or git mutation).
			if (!onlyKeys(frame, ALLOWED_END_KEYS)) {
				throw new ManagedRoutingError("Invalid managed_plan_phase end request.");
			}
			return signal => this.#runEnd(signal);
		}
		throw new ManagedRoutingError("Invalid managed_plan_phase action.");
	}

	#prepareRebindPlanPhase(frame: Record<string, unknown>): (signal: AbortSignal) => Promise<RpcManagedPlanPhaseResult> {
		if (this.#root.writePolicy === "read-only-strict") {
			throw new ManagedRoutingError(writePolicyRefusal(this.#root.writePolicy, "begin_plan_phase"));
		}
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
		const images = boundAttachments(command.attachments, call.attachments);
		const digest = digestOf(params);
		if (digest !== call.digest) throw new Error("Conflicting managed task.");
		if (this.#root.writePolicy === "read-only-strict") {
			for (const task of params.tasks) {
				if (task.isolated === true) {
					throw new ManagedRoutingError(strictReadOnlyViolation(task.agent, undefined, true)!);
				}
			}
		}
		const toolParams: RpcManagedTaskParams = {
			context: params.context,
			tasks: params.tasks.map(({ agent, task, solutionSpace, rows, isolated, independent }) => ({
				agent,
				task,
				solutionSpace,
				...(rows !== undefined ? { rows } : {}),
				...(isolated !== undefined ? { isolated } : {}),
				...(independent !== undefined ? { independent } : {}),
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
		let refusal: ManagedRefusalCategory | undefined;
		this.#active.set(handle, { toolCallId, controller });
		this.#root.tasks.set(handle, {
			origin: call.origin,
			digest,
			allowChatModelPins: call.allowChatModelPins,
			itemOverrides,
			...(images.length > 0 ? { images } : {}),
			check,
			consume: actual => {
				check();
				if (consumed || digestOf(actual) !== toolDigest) throw new Error("The admitted task changed or already ran.");
				consumed = true;
			},
			refused: category => {
				refusal = category;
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
					if (refusal && result.status === "failed") result.error = REFUSAL_MESSAGES[refusal];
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
			attempt.item !== String(index) || (attempt.taskDigest ?? attempt.digest) !== digest || attempt.state !== managed.state ||
			!managedEvidence?.sessionId || attempt.child !== managedEvidence.sessionId ||
			(managed.state === "verified" && (
				!attempt.spent || !attempt.served || !servedPoolProven(grant, attempt.served) ||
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
			// A child on another Mac that never proved its end is unknown, not failed: nothing may rerun it.
			const unconfirmed = isTaskToolDetails(details) && details.results.some(item => item.unconfirmed);
			frame.results = [...receipts.values()].sort((a, b) => a.index - b.index);
			if (frame.results.some(item => item.managed.state === "cancelled") ||
				(isTaskToolDetails(details) && details.results.some(item => item.aborted))) frame.status = "cancelled";
			else if (unconfirmed) frame.status = "interrupted";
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
