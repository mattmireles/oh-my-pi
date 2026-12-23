/** Private execution-root RPC. The wrapped native task tool still owns discovery, approvals and execution. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isAmbientKeyLockEnv, isRecord } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import type { AgentSession } from "../../session/agent-session";
import type { ManagedRoot } from "../../task/managed/roots";
import { isTaskToolDetails, type SingleResult } from "../../task/task-details";
import type { RpcManagedTaskCommand, RpcManagedTaskKey, RpcManagedTaskParams, RpcManagedTaskResult } from "./rpc-types";

const MAX_TASKS = 8;
const MAX_INPUT_BYTES = 128 * 1024;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
// Leave room for JSON escaping within one RPC frame. Full output is paged by native child id.
const MAX_ITEM_CHARS = 12 * 1024;
const MAX_RESULT_BYTES = 768 * 1024;
const RESULT_RECEIPT = "managed-task-result";
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const exact = (value: Record<string, unknown>, keys: string[]) =>
	Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

const ALLOWED_ITEM_KEYS = new Set(["agent", "solutionSpace", "task", "taskClass", "model", "effort"]);
const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "max"]);

/** Match the host's sortedKeys/withoutEscapingSlashes encoding only for the admitted vocabulary. */
function digestOf(params: unknown): string {
	if (
		!isRecord(params) || !exact(params, ["context", "tasks"]) || !nonempty(params.context) ||
		!Array.isArray(params.tasks) || !params.tasks.length || params.tasks.length > MAX_TASKS
	) throw new Error("Invalid managed task batch.");
	for (const item of params.tasks) {
		if (
			!isRecord(item) ||
			!Object.keys(item).every(key => ALLOWED_ITEM_KEYS.has(key)) ||
			!nonempty(item.agent) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(item.agent) ||
			!nonempty(item.solutionSpace) || !nonempty(item.task) ||
			(item.taskClass !== undefined && !nonempty(item.taskClass)) ||
			(item.model !== undefined && !nonempty(item.model)) ||
			(item.effort !== undefined && (typeof item.effort !== "string" || !ALLOWED_EFFORTS.has(item.effort))) ||
			(item.taskClass !== undefined && item.model !== undefined)
		) throw new Error("Invalid managed task item.");
	}
	const bytes = JSON.stringify(params, [
		"agent",
		"context",
		"effort",
		"model",
		"solutionSpace",
		"task",
		"taskClass",
		"tasks",
	]);
	if (Buffer.byteLength(bytes) > MAX_INPUT_BYTES) throw new Error("Managed task batch is too large.");
	return sha256(bytes);
}

function readPrivate(file: string): string {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > MAX_RESULT_BYTES)
			throw new Error("Expected a private managed task record.");
		return fs.readFileSync(fd, "utf8");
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

// Startup dialogs and negotiation are answered by rpc-mode before its command queue.
const allowed = {
	get_state: true,
	set_event_filter: true,
	get_background_work: true,
	get_session_lease: true,
	set_subagent_subscription: true,
	get_subagents: true,
	get_subagent_messages: true,
	cancel_subagent: true,
};

type Receipt = RpcManagedTaskResult["results"][number];

/** One per authenticated connection (one per shard session), never installed on an ordinary v2 worker. */
export class RpcManagedTasks {
	readonly #active = new Map<string, { toolCallId: string; controller: AbortController }>();
	readonly #session: AgentSession;
	readonly #root: ManagedRoot;
	readonly #file: string;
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
		if (!manager.getEntries().some(entry => entry.type === "custom" && entry.customType === "managed-execution"))
			manager.appendCustomEntry("managed-execution", { version: 1 });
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
		for (const { controller } of this.#active.values()) controller.abort();
	}

	/** Admission is synchronous and durable. Long approvals and execution never delay the response. */
	handle(frame: unknown, output: (frame: object) => void, track: (task: Promise<void>) => void): boolean {
		if (!isRecord(frame) || typeof frame.type !== "string" || Object.hasOwn(allowed, frame.type)) return false;
		const response = { id: frame.id, command: frame.type, type: "response" };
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
		const bytes = readPrivate(binding);
		const call: unknown = JSON.parse(bytes);
		const chat = path.dirname(path.dirname(file));
		if (
			!isRecord(call) || call.managedTasks !== 2 || typeof call.allowChatModelPins !== "boolean" ||
			call.root !== session.sessionId || call.chatId !== path.basename(chat) ||
			!nonempty(call.origin) || !nonempty(call.nativeSessionId) || !nonempty(call.generation) ||
			!nonempty(call.turn) || !/^\d+$/.test(call.turn) || call.toolCallId !== toolCallId ||
			!nonempty(call.model) || !call.model.startsWith(`acp:${call.origin}/`) || !Array.isArray(call.authors) ||
			!call.authors.every(nonempty) || handle !== sha256(`${call.root}\0${call.generation}\0${toolCallId}`)
		) throw new Error("Unbound managed task.");
		const cwd = session.sessionManager.getCwd();
		const index = path.join(chat, "..", "..", "sessions.json");
		let revision: bigint | undefined;
		let inode: bigint | undefined;
		const checkScope = () => {
			if (
				this.#closed || session.model || !isAmbientKeyLockEnv() || !cfgOffline.get(session.settings) || session.sessionFile !== file ||
				session.sessionId !== call.root || session.sessionManager.getCwd() !== cwd || readPrivate(binding) !== bytes
			) throw new Error("Managed task scope changed.");
			// An approval, hook or provider slot may suspend while the host revokes the attachment.
			const stat = fs.lstatSync(index, { bigint: true });
			if (stat.ctimeNs === revision && stat.ino === inode) return;
			if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n) || stat.size > MAX_INDEX_BYTES)
				throw new Error("Invalid session index.");
			const rows = JSON.parse(fs.readFileSync(index, "utf8")) as Array<Record<string, unknown>>;
			const matches = rows.filter(row => row.id === call.chatId || row.acpSessionId === call.nativeSessionId ||
				(isRecord(row.managedExecution) && (row.managedExecution.root === call.root || row.managedExecution.sessionFile === file)));
			const row = matches[0];
			const live = row?.managedExecution;
			if (
				matches.length !== 1 || !row || row.id !== call.chatId || row.harnessId !== `acp:${call.origin}` ||
				!nonempty(row.cwd) || fs.realpathSync(fileURLToPath(row.cwd)) !== fs.realpathSync(cwd) ||
				!isRecord(live) || live.origin !== call.origin || live.root !== call.root || live.sessionFile !== file ||
				live.nativeSessionId !== call.nativeSessionId || live.generation !== call.generation || row.acpSessionId !== call.nativeSessionId
			) throw new Error("Inactive managed task.");
			revision = stat.ctimeNs;
			inode = stat.ino;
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
			tasks: params.tasks.map(({ agent, task, solutionSpace }) => ({ agent, task, solutionSpace })),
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
		if (
			!grant || !managed || !attempt || attempt.agentId !== id || attempt.call !== handle ||
			attempt.item !== String(index) || attempt.digest !== digest || attempt.state !== managed.state ||
			!managedEvidence?.sessionId || attempt.child !== managedEvidence.sessionId ||
			(managed.state === "verified" && (!attempt.spent || !grant.pool || !attempt.served || attempt.served.pool !== grant.pool ||
				attempt.served.isFallback !== false || attempt.served.route !== managed.served?.route ||
				attempt.served.level !== managed.served?.level || exitCode !== 0 || !output.trim()))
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
