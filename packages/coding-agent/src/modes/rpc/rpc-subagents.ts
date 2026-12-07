import * as fs from "node:fs/promises";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry } from "../../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../../registry/persisted-agents";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { FileEntry, SessionMessageEntry } from "../../session/session-entries";
import { parseSessionEntries } from "../../session/session-loader";
import { type AgentProgress } from "../../task/task-details";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../task";
import type { EventBus } from "../../utils/event-bus";
import type {
	RpcSubagentEventFrame,
	RpcSubagentFrame,
	RpcSubagentMessagesResult,
	RpcSubagentSnapshot,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";

export interface RpcSubagentTranscriptSelector {
	subagentId?: string;
	sessionFile?: string;
	fromByte?: number;
}

type RpcSubagentOutput = (frame: RpcSubagentFrame) => void;

const MAX_RETAINED_TRANSCRIPT_REFERENCES = 256;

/** Largest journal tail {@link transcriptEndsMidTurn} reads while looking for the last message entry. */
const MAX_TAIL_SCAN_BYTES = 8 * 1024 * 1024;

/** The persisted `yield` tool ends a structured-output subagent: its call and result close the run. */
const YIELD_TOOL_NAME = "yield";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a `message` journal entry leaves its run unfinished: the last message of a finished subagent
 * is an assistant turn that stopped (`stop`, `length`, `error`, `aborted`), or the `yield` call/result
 * of a structured-output run. A trailing prompt, tool result or assistant tool call means the engine
 * stopped before the run could answer.
 */
function messageEntryIsMidTurn(message: Record<string, unknown>): boolean {
	switch (message.role) {
		case "assistant": {
			if (message.stopReason !== "toolUse") return false;
			const calls = Array.isArray(message.content)
				? message.content.filter(part => isRecord(part) && part.type === "toolCall")
				: [];
			return !(calls.length > 0 && calls.every(call => isRecord(call) && call.name === YIELD_TOOL_NAME));
		}
		case "toolResult":
			return message.toolName !== YIELD_TOOL_NAME;
		case "user":
			return true;
		default:
			return false;
	}
}

/**
 * Whether the journal at `sessionFile` ends mid-turn: its last `message` entry is a prompt, a tool result
 * or a tool call nothing answered (see {@link messageEntryIsMidTurn}), so the subagent was still running
 * when its engine stopped. Reads only the journal's tail. A missing, empty or message-less file, or a last
 * message further back than {@link MAX_TAIL_SCAN_BYTES}, is not reported as mid-turn: the caller's own
 * checks (revival) judge those.
 */
export async function transcriptEndsMidTurn(sessionFile: string): Promise<boolean> {
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(sessionFile, "r");
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
	try {
		const { size } = await handle.stat();
		let window = Math.min(size, 64 * 1024);
		for (;;) {
			const start = size - window;
			const buffer = Buffer.allocUnsafe(window);
			const { bytesRead } = await handle.read(buffer, 0, window, start);
			const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
			// The first line of a window that does not start the file is cut; try it only once the window covers the file.
			const firstComplete = start === 0 ? 0 : 1;
			for (let index = lines.length - 1; index >= firstComplete; index--) {
				const line = lines[index];
				if (line.length === 0) continue;
				let entry: unknown;
				try {
					entry = JSON.parse(line);
				} catch {
					// A line the crash cut short: the entry before it is the last complete one.
					continue;
				}
				if (isRecord(entry) && entry.type === "message" && isRecord(entry.message)) {
					return messageEntryIsMidTurn(entry.message);
				}
			}
			if (start === 0 || window >= MAX_TAIL_SCAN_BYTES) return false;
			window = Math.min(size, window * 4, MAX_TAIL_SCAN_BYTES);
		}
	} finally {
		await handle.close();
	}
}

function isSessionMessageEntry(entry: FileEntry): entry is SessionMessageEntry {
	return entry.type === "message";
}

function statusFromLifecycle(status: SubagentLifecyclePayload["status"]): AgentProgress["status"] {
	return status === "started" ? "running" : status;
}

function isTerminalLifecycleStatus(status: SubagentLifecyclePayload["status"]): boolean {
	return status !== "started";
}

function hasSameOwner(
	payload: Pick<SubagentLifecyclePayload | SubagentProgressPayload, "parentToolCallId" | "sessionFile">,
	snapshot: RpcSubagentSnapshot,
): boolean {
	if (payload.parentToolCallId !== undefined && snapshot.parentToolCallId !== undefined) {
		return payload.parentToolCallId === snapshot.parentToolCallId;
	}
	if (payload.sessionFile !== undefined && snapshot.sessionFile !== undefined) {
		return payload.sessionFile === snapshot.sessionFile;
	}
	return true;
}

function addPruned(set: Set<string>, value: string, maxSize: number): void {
	set.delete(value);
	set.add(value);
	while (set.size > maxSize) {
		const oldest = set.keys().next();
		if (oldest.done) break;
		set.delete(oldest.value);
	}
}

export async function readRpcSubagentTranscript(sessionFile: string, fromByte = 0): Promise<RpcSubagentMessagesResult> {
	let startByte = Number.isFinite(fromByte) ? Math.max(0, Math.trunc(fromByte)) : 0;
	const file = Bun.file(sessionFile);
	let size: number;
	try {
		({ size } = await fs.stat(sessionFile));
	} catch (err) {
		if (!isEnoent(err)) throw err;
		return {
			sessionFile,
			fromByte: startByte,
			nextByte: startByte,
			reset: false,
			entries: [],
			messages: [],
		};
	}
	let reset = false;
	if (startByte > size) {
		startByte = 0;
		reset = true;
	}

	const text = startByte >= size ? "" : await file.slice(startByte).text();
	const lastNewline = text.lastIndexOf("\n");
	const completeText = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
	const entries = completeText.length > 0 ? parseSessionEntries(completeText) : [];
	const nextByte = startByte + Buffer.byteLength(completeText, "utf8");

	return {
		sessionFile,
		fromByte: startByte,
		nextByte,
		reset,
		entries,
		messages: entries.filter(isSessionMessageEntry).map(entry => entry.message),
	};
}

export class RpcSubagentRegistry {
	#subagents = new Map<string, RpcSubagentSnapshot>();
	#transcriptSessionFilesBySubagentId = new Map<string, string>();
	#staleSubagentIds = new Set<string>();
	#unsubscribers: Array<() => void> = [];
	#eventUnsubscribe: (() => void) | undefined;
	#observabilityBus: EventBus | undefined;
	#output: RpcSubagentOutput;
	#subscriptionLevel: RpcSubagentSubscriptionLevel = "off";
	/** The session's current transcript file; its artifacts tree holds the journals {@link hydratePersistedTranscripts} reads. */
	#currentSessionFile: () => string | undefined;
	/** Bumped by {@link clear} so a hydration begun for an earlier session never seeds this one. */
	#generation = 0;
	/** The root whose persisted subagents seeded the transcript map (or are being read), once per {@link clear}. */
	#hydration: { generation: number; root: string; promise: Promise<void> } | undefined;

	/**
	 * @param currentSessionFile the session's live transcript file. Finished subagents that an earlier
	 *   process (or an earlier stay on this session) left in that file's artifacts tree are found on
	 *   demand: see {@link ensureKnown}.
	 */
	constructor(
		observabilityBus: EventBus,
		output: RpcSubagentOutput,
		currentSessionFile: () => string | undefined = () => undefined,
	) {
		this.#observabilityBus = observabilityBus;
		this.#output = output;
		this.#currentSessionFile = currentSessionFile;
		this.#unsubscribers.push(
			observabilityBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				this.handleLifecycle(data as SubagentLifecyclePayload);
			}),
			observabilityBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
				this.handleProgress(data as SubagentProgressPayload);
			}),
		);
	}

	dispose(): void {
		this.#eventUnsubscribe?.();
		this.#eventUnsubscribe = undefined;
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers = [];
		this.#observabilityBus = undefined;
		this.#subagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
		this.#staleSubagentIds.clear();
		this.#generation++;
		this.#hydration = undefined;
	}

	clear(): void {
		this.#generation++;
		this.#hydration = undefined;
		for (const subagentId of this.#subagents.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		for (const subagentId of this.#transcriptSessionFilesBySubagentId.keys()) {
			addPruned(this.#staleSubagentIds, subagentId, MAX_RETAINED_TRANSCRIPT_REFERENCES);
		}
		this.#subagents.clear();
		this.#transcriptSessionFilesBySubagentId.clear();
	}

	setSubscriptionLevel(level: RpcSubagentSubscriptionLevel): void {
		const observabilityBus = this.#observabilityBus;
		if (level === "events" && !this.#eventUnsubscribe && observabilityBus) {
			this.#eventUnsubscribe = observabilityBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				this.handleEvent(data as SubagentEventPayload);
			});
		} else if (level !== "events" && this.#eventUnsubscribe) {
			this.#eventUnsubscribe();
			this.#eventUnsubscribe = undefined;
		}
		this.#subscriptionLevel = level;
	}

	/**
	 * Make the finished subagents persisted under the session's transcript reachable by id or file:
	 * a no-op for an id or file the roster already knows (reported live this stay, or read earlier), else
	 * one scan of the session's artifacts tree per {@link clear} (see {@link hydratePersistedTranscripts}).
	 * Called by the commands that name a subagent not currently running, never at session open, so a
	 * session with many subagent journals pays nothing until a host asks for one.
	 */
	async ensureKnown(selector: RpcSubagentTranscriptSelector): Promise<void> {
		if (selector.subagentId) {
			if (this.getTranscriptSessionFile(selector.subagentId)) return;
		} else if (selector.sessionFile) {
			if (this.#hasTranscriptSessionFile(selector.sessionFile)) return;
		} else {
			return;
		}
		await this.hydratePersistedTranscripts();
	}

	/**
	 * Register the subagent journals under the session's artifacts tree as parked registry refs (headers
	 * only, so a revival or the Agent Hub finds them) and remember each one's journal in the transcript
	 * map, most recent first within {@link MAX_RETAINED_TRANSCRIPT_REFERENCES}. They never join
	 * {@link getSubagents}: that stays the running roster, so steering and cancelling still answer
	 * "not running" for a finished subagent. Only refs inside this session's tree are kept (a same-id
	 * agent of another session is never taken), killed ones included so their journal stays readable;
	 * messaging refuses them by status. Concurrent callers share one scan; a scan that fails is
	 * logged and retried by the next caller. A {@link clear} during the scan discards its result.
	 */
	hydratePersistedTranscripts(): Promise<void> {
		const root = this.#currentSessionFile();
		if (!root?.endsWith(".jsonl")) return Promise.resolve();
		const generation = this.#generation;
		if (this.#hydration?.generation === generation && this.#hydration.root === root) return this.#hydration.promise;
		const promise = this.#hydrate(root, generation).catch(error => {
			if (this.#hydration?.promise === promise) this.#hydration = undefined;
			logger.warn("Persisted subagent roster hydration failed", { rootSessionFile: root, error: String(error) });
		});
		this.#hydration = { generation, root, promise };
		return promise;
	}

	async #hydrate(root: string, generation: number): Promise<void> {
		const current = () => this.#generation === generation && this.#currentSessionFile() === root;
		const registry = AgentRegistry.global();
		const owned = new Map<string, string>();
		await registerPersistedSubagents(registry, root, { hydrateHistory: false, owned, shouldContinue: current });
		if (!current()) return;
		const restored: Array<{ id: string; sessionFile: string; recency: number }> = [];
		for (const [id, sessionFile] of owned) {
			const ref = registry.get(id);
			if (ref?.kind !== "sub" || ref.sessionFile !== sessionFile || !isSessionTreeRef(ref, root)) continue;
			restored.push({ id, sessionFile, recency: ref.lastActivity });
		}
		restored.sort((a, b) => a.recency - b.recency);
		// Oldest first; what this stay learned live is newer than anything on disk, so it goes last.
		const merged = new Map<string, string>();
		for (const { id, sessionFile } of restored.slice(-MAX_RETAINED_TRANSCRIPT_REFERENCES))
			merged.set(id, sessionFile);
		for (const [id, sessionFile] of this.#transcriptSessionFilesBySubagentId) {
			merged.delete(id);
			merged.set(id, sessionFile);
		}
		while (merged.size > MAX_RETAINED_TRANSCRIPT_REFERENCES) {
			const oldest = merged.keys().next();
			if (oldest.done) break;
			merged.delete(oldest.value);
		}
		this.#transcriptSessionFilesBySubagentId = merged;
	}

	getSubscriptionLevel(): RpcSubagentSubscriptionLevel {
		return this.#subscriptionLevel;
	}

	getSubagents(): RpcSubagentSnapshot[] {
		return [...this.#subagents.values()].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
	}

	#rememberTranscriptSession(subagentId: string, sessionFile: string | undefined): void {
		if (!sessionFile) return;
		this.#transcriptSessionFilesBySubagentId.delete(subagentId);
		this.#transcriptSessionFilesBySubagentId.set(subagentId, sessionFile);
		while (this.#transcriptSessionFilesBySubagentId.size > MAX_RETAINED_TRANSCRIPT_REFERENCES) {
			const oldest = this.#transcriptSessionFilesBySubagentId.keys().next();
			if (oldest.done) break;
			this.#transcriptSessionFilesBySubagentId.delete(oldest.value);
		}
	}

	#hasTranscriptSessionFile(sessionFile: string): boolean {
		for (const snapshot of this.#subagents.values()) {
			if (snapshot.sessionFile === sessionFile) return true;
		}
		for (const transcriptSessionFile of this.#transcriptSessionFilesBySubagentId.values()) {
			if (transcriptSessionFile === sessionFile) return true;
		}
		return false;
	}

	handleLifecycle(payload: SubagentLifecyclePayload): void {
		const existing = this.#subagents.get(payload.id);
		if (existing && !hasSameOwner(payload, existing)) return;
		if (!existing && payload.status !== "started") return;
		if (payload.status === "started") {
			this.#staleSubagentIds.delete(payload.id);
		}
		const sessionFile = payload.sessionFile ?? existing?.sessionFile;
		const snapshot: RpcSubagentSnapshot = {
			id: payload.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: payload.description ?? existing?.description,
			status: statusFromLifecycle(payload.status),
			task: existing?.task,
			assignment: existing?.assignment,
			sessionFile,
			sessionId: payload.sessionId ?? existing?.sessionId ?? "",
			model: payload.model ?? existing?.model,
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			lastUpdate: Date.now(),
			progress: existing?.progress,
		};
		this.#rememberTranscriptSession(payload.id, sessionFile);
		if (isTerminalLifecycleStatus(payload.status)) {
			this.#subagents.delete(payload.id);
		} else {
			this.#subagents.set(payload.id, snapshot);
		}
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_lifecycle", payload });
		}
	}

	handleProgress(payload: SubagentProgressPayload): void {
		const progress = payload.progress;
		if (this.#staleSubagentIds.has(progress.id)) return;
		const existing = this.#subagents.get(progress.id);
		if (!existing) return;
		if (!hasSameOwner(payload, existing)) return;
		const sessionFile = payload.sessionFile ?? existing?.sessionFile;
		this.#rememberTranscriptSession(progress.id, sessionFile);
		this.#subagents.set(progress.id, {
			id: progress.id,
			index: payload.index,
			agent: payload.agent,
			agentSource: payload.agentSource,
			description: progress.description ?? existing?.description,
			status: progress.status,
			task: payload.task,
			assignment: payload.assignment,
			sessionFile,
			sessionId: existing.sessionId,
			model: existing.model,
			lastUpdate: Date.now(),
			parentToolCallId: payload.parentToolCallId ?? existing?.parentToolCallId,
			progress,
		});
		if (this.#subscriptionLevel !== "off") {
			this.#output({ type: "subagent_progress", payload });
		}
	}

	handleEvent(payload: SubagentEventPayload): void {
		if (this.#staleSubagentIds.has(payload.id)) return;
		if (this.#subscriptionLevel !== "events") return;
		this.#output({ type: "subagent_event", payload } satisfies RpcSubagentEventFrame);
	}

	/**
	 * The transcript file this session's roster recorded for `subagentId`, kept
	 * after the subagent finishes (bounded to the latest
	 * {@link MAX_RETAINED_TRANSCRIPT_REFERENCES}); `undefined` for an id this
	 * session never reported, or one dropped by {@link clear} and not yet found
	 * again by {@link ensureKnown}.
	 */
	getTranscriptSessionFile(subagentId: string): string | undefined {
		return this.#subagents.get(subagentId)?.sessionFile ?? this.#transcriptSessionFilesBySubagentId.get(subagentId);
	}

	resolveSessionFile(selector: RpcSubagentTranscriptSelector): string {
		if (selector.subagentId) {
			const snapshot = this.#subagents.get(selector.subagentId);
			const sessionFile = snapshot?.sessionFile ?? this.#transcriptSessionFilesBySubagentId.get(selector.subagentId);
			if (!sessionFile) {
				throw new Error(`Unknown subagent or session file unavailable: ${selector.subagentId}`);
			}
			return sessionFile;
		}

		if (selector.sessionFile) {
			if (this.#hasTranscriptSessionFile(selector.sessionFile)) return selector.sessionFile;
			throw new Error("Unknown subagent session file");
		}

		throw new Error("get_subagent_messages requires subagentId or sessionFile");
	}
}

/** A running subagent from this session's roster, bound to its live registry ref. */
export interface RpcOwnedSubagent {
	ref: AgentRef;
	session: AgentSessionHandle;
}

/**
 * Resolve a `get_subagents` id to its running, live registry ref, or
 * `undefined` when the host must not reach it (unknown, finished, accepted,
 * parked, aborted, or another session's agent).
 *
 * Agent ids are unique only within one parent session's artifacts scope, and
 * the process-global registry keeps the latest ref per id, so the ref must
 * carry the transcript file this session's roster recorded
 * (`<artifactsDir>/<id>.jsonl`). The ref must also still be `running`: it goes
 * `idle` once the parent accepts its result, before the terminal lifecycle
 * frame prunes the roster, and a running ref always holds a live session.
 */
export function resolveOwnedLiveSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
): RpcOwnedSubagent | undefined {
	const snapshot = subagentRegistry.getSubagents().find(candidate => candidate.id === subagentId);
	// Progress can briefly report a terminal status before the terminal
	// lifecycle frame prunes the snapshot; treat that as not running.
	if ((snapshot?.status !== "running" && snapshot?.status !== "pending") || !snapshot.sessionFile) return undefined;
	const ref = AgentRegistry.global().get(subagentId);
	if (ref?.kind !== "sub" || ref.status !== "running" || !ref.session || ref.sessionFile !== snapshot.sessionFile) {
		return undefined;
	}
	return { ref, session: ref.session };
}

/**
 * Resolve a subagent id to its finished, resumable registry ref, or
 * `undefined` when the host must not wake it (unknown, still running, aborted,
 * or another session's agent).
 *
 * Ownership mirrors {@link resolveOwnedLiveSubagent}: agent ids are unique only
 * within one parent session's artifacts scope while the process-global registry
 * keeps the latest ref per id, so the ref must carry the transcript file this
 * session's roster recorded for the id, which outlives the subagent's terminal
 * frame. A ref that is `idle` (result accepted, session still live) or `parked`
 * (session disposed, transcript on disk) is the one a message resumes.
 */
export function resolveOwnedResumableSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getTranscriptSessionFile">,
	subagentId: string,
): AgentRef | undefined {
	const sessionFile = subagentRegistry.getTranscriptSessionFile(subagentId);
	if (!sessionFile) return undefined;
	const ref = AgentRegistry.global().get(subagentId);
	if (ref?.kind !== "sub" || (ref.status !== "idle" && ref.status !== "parked")) return undefined;
	return ref.sessionFile === sessionFile ? ref : undefined;
}
