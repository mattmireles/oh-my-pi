import * as fs from "node:fs/promises";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type AgentRef, AgentRegistry } from "../../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../../registry/persisted-agents";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { hasRestorableTurn } from "../../session/exit-diagnostics";
import type { FileEntry, SessionEntry, SessionMessageEntry } from "../../session/session-entries";
import { parseSessionEntries } from "../../session/session-loader";
import { type AgentProgress } from "../../task/task-details";
import { strictReadOnlyViolation } from "../../task/write-policy";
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

/** What the roster needs of the session it serves, read live (the session changes under it). */
export interface RpcSubagentSessionSource {
	/** A host execution root has no parent turn to project progress through. */
	executionOnly?: boolean;
	/** The session's current transcript file. */
	sessionFile(): string | undefined;
	/** The session's registry agent id (`main`, or `shard:<id>` in a shard); restored top-level subagents are its children. */
	agentId?(): string | undefined;
}

/** How long a failed hydration scan is not retried by further lookups. */
const HYDRATION_RETRY_MS = 30_000;

const MAX_RETAINED_TRANSCRIPT_REFERENCES = 256;

/** Largest journal tail {@link transcriptEndsMidTurn} reads while looking for the last messages. */
const MAX_TAIL_SCAN_BYTES = 8 * 1024 * 1024;

/** The structured-output tool that ends a run; only a call that is not an incremental or failed yield closes it. */
const YIELD_TOOL_NAME = "yield";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether `message` is the result of a yield that ends the run: the same test the session applies live
 * (`#isTerminalYieldToolResult`). An incremental yield (`type: [...]`) or a failed one lets the run go on.
 */
function isTerminalYieldResult(message: Record<string, unknown>): boolean {
	if (message.role !== "toolResult" || message.toolName !== YIELD_TOOL_NAME || message.isError === true) return false;
	const details = message.details;
	if (!isRecord(details)) return true;
	return !(
		details.status === "success" &&
		Array.isArray(details.type) &&
		details.type.length > 0 &&
		details.type.every(item => typeof item === "string")
	);
}

/** A peer or host message that asks the recipient something (not a progress note or a broadcast from a non-parent). */
function isWakePrompt(entry: Record<string, unknown>): boolean {
	if (entry.type !== "custom_message" || entry.customType !== "irc:incoming" || entry.excludeFromContext === true) {
		return false;
	}
	const details = isRecord(entry.details) ? entry.details : {};
	return details.progress !== true && !(details.broadcast === true && details.fromParent !== true);
}

/**
 * Whether the journal entries (a suffix of a journal, oldest first) end mid-turn: the writer stopped before the run
 * answered. This is the engine's own reading of a branch a process left unfinished (`hasRestorableTurn`, which is what
 * `omp --restore` goes on with): a prompt or tool results nothing answered, tool calls without results (also under
 * `stopReason: "stop"`), an abort exit recovery wrote for a graceful stop. A turn closed by an error or abort (its
 * placeholder tool results follow), a trailing normal `session_exit` with nothing pending, and a terminal `yield`
 * leave nothing unfinished. A wake prompt (`irc:incoming` custom message) after the last message is unanswered too.
 */
export function entriesEndMidTurn(entries: readonly unknown[]): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (!isRecord(entry)) continue;
		if (isWakePrompt(entry)) return true;
		if (entry.type !== "message" || !isRecord(entry.message)) continue;
		if (isTerminalYieldResult(entry.message)) return false;
		break;
	}
	return hasRestorableTurn(entries as readonly SessionEntry[]);
}

/** The newest journal entries of `sessionFile`, oldest first: a suffix holding at least two `message` entries (or the whole file, or 8 MB). */
async function readJournalTail(sessionFile: string): Promise<unknown[]> {
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(sessionFile, "r");
	} catch (err) {
		if (isEnoent(err)) return [];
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
			// The first line of a window that does not start the file is cut.
			const entries: unknown[] = [];
			let messages = 0;
			for (let index = start === 0 ? 0 : 1; index < lines.length; index++) {
				if (lines[index].length === 0) continue;
				try {
					const entry: unknown = JSON.parse(lines[index]);
					entries.push(entry);
					if (isRecord(entry) && entry.type === "message") messages++;
				} catch {
					// A line the crash cut short: the entries before it are the complete ones.
				}
			}
			if (messages >= 2 || start === 0 || window >= MAX_TAIL_SCAN_BYTES) return entries;
			window = Math.min(size, window * 4, MAX_TAIL_SCAN_BYTES);
		}
	} finally {
		await handle.close();
	}
}

/**
 * Whether the journal at `sessionFile` ends mid-turn ({@link entriesEndMidTurn}), so its subagent was still running
 * when its engine stopped. Reads only the journal's tail. A missing or empty file, or a last message further back than
 * {@link MAX_TAIL_SCAN_BYTES}, is not reported as mid-turn: the caller's own checks (revival) judge those.
 */
export async function transcriptEndsMidTurn(sessionFile: string): Promise<boolean> {
	return entriesEndMidTurn(await readJournalTail(sessionFile));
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
	/** The session this roster serves: its live transcript file (whose artifacts tree {@link hydratePersistedTranscripts} reads) and agent id. */
	#session: RpcSubagentSessionSource;
	/** Bumped by {@link clear} so a hydration begun for an earlier session never seeds this one. */
	#generation = 0;
	/**
	 * The root whose persisted subagents seeded the transcript map (or are being read), once per {@link clear}.
	 * A failed scan stays latched until `retryAt`, so a persistent error does not rescan on every miss.
	 */
	#hydration: { generation: number; root: string; promise: Promise<void>; retryAt?: number } | undefined;
	/** The ids the map holds because a scan of `root` restored them (not because this stay reported them live). */
	#restored: { root: string; ids: Set<string> } | undefined;

	/**
	 * @param session the session this roster serves. Finished subagents that an earlier process (or an earlier
	 *   stay on this session) left in its transcript's artifacts tree are found on demand: see {@link ensureKnown}.
	 */
	constructor(
		observabilityBus: EventBus,
		output: RpcSubagentOutput,
		session: RpcSubagentSessionSource = { sessionFile: () => undefined },
	) {
		this.#observabilityBus = observabilityBus;
		this.#output = output;
		this.#session = session;
		if (session.executionOnly) this.#subscriptionLevel = "progress";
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
		this.#restored = undefined;
	}

	clear(): void {
		this.#generation++;
		this.#hydration = undefined;
		this.#restored = undefined;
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
		this.#dropRestoredFromOtherRoot();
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
		this.#dropRestoredFromOtherRoot();
		const root = this.#session.sessionFile();
		if (!root?.endsWith(".jsonl")) return Promise.resolve();
		const generation = this.#generation;
		const held = this.#hydration;
		if (
			held?.generation === generation &&
			held.root === root &&
			(held.retryAt === undefined || Date.now() < held.retryAt)
		) {
			return held.promise;
		}
		const promise = this.#hydrate(root, generation).catch(error => {
			if (this.#hydration?.promise === promise) this.#hydration.retryAt = Date.now() + HYDRATION_RETRY_MS;
			logger.warn("Persisted subagent roster hydration failed", { rootSessionFile: root, error: String(error) });
		});
		this.#hydration = { generation, root, promise };
		return promise;
	}

	/**
	 * A session change that did not reach {@link clear} (an extension's switch or new) leaves the map the previous
	 * session's: drop what a scan of another root restored, keep what this stay reported live.
	 */
	#dropRestoredFromOtherRoot(): void {
		const restored = this.#restored;
		if (!restored || restored.root === this.#session.sessionFile()) return;
		for (const id of restored.ids) this.#transcriptSessionFilesBySubagentId.delete(id);
		this.#restored = undefined;
		this.#hydration = undefined;
	}

	async #hydrate(root: string, generation: number): Promise<void> {
		const current = () => this.#generation === generation && this.#session.sessionFile() === root;
		const registry = AgentRegistry.global();
		const owned = new Map<string, string>();
		const skipped = new Map<string, string>();
		await registerPersistedSubagents(registry, root, {
			hydrateHistory: false,
			owned,
			skipped,
			rootAgentId: this.#session.agentId?.(),
			shouldContinue: current,
		});
		if (!current()) return;
		const restored: Array<{ id: string; sessionFile: string; recency: number }> = [];
		for (const [id, sessionFile] of owned) {
			const ref = registry.get(id);
			if (ref?.kind !== "sub" || ref.sessionFile !== sessionFile || !isSessionTreeRef(ref, root)) continue;
			restored.push({ id, sessionFile, recency: ref.lastActivity });
		}
		restored.sort((a, b) => a.recency - b.recency);
		// Oldest first. A journal whose id another session's ref holds is readable but never messageable (the
		// registry ref names the other file), so it goes first. What this stay learned live is newer than
		// anything on disk, so it goes last.
		const merged = new Map<string, string>();
		for (const [id, sessionFile] of skipped) if (!owned.has(id)) merged.set(id, sessionFile);
		for (const { id, sessionFile } of restored.slice(-MAX_RETAINED_TRANSCRIPT_REFERENCES))
			merged.set(id, sessionFile);
		const ids = new Set(merged.keys());
		for (const [id, sessionFile] of this.#transcriptSessionFilesBySubagentId) {
			merged.delete(id);
			merged.set(id, sessionFile);
			ids.delete(id);
		}
		while (merged.size > MAX_RETAINED_TRANSCRIPT_REFERENCES) {
			const oldest = merged.keys().next();
			if (oldest.done) break;
			merged.delete(oldest.value);
			ids.delete(oldest.value);
		}
		this.#transcriptSessionFilesBySubagentId = merged;
		this.#restored = { root, ids };
	}

	getSubscriptionLevel(): RpcSubagentSubscriptionLevel {
		return this.#subscriptionLevel;
	}

	getSubagents(): RpcSubagentSnapshot[] {
		return [...this.#subagents.values()].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
	}

	#rememberTranscriptSession(subagentId: string, sessionFile: string | undefined): void {
		if (!sessionFile) return;
		this.#restored?.ids.delete(subagentId);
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
			compactionBoundaries: existing?.compactionBoundaries,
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
			compactionBoundaries: payload.compactionBoundaries,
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
	const ref = resolveOwnedRunningSubagent(subagentRegistry, subagentId);
	return ref?.session ? { ref, session: ref.session } : undefined;
}

/**
 * {@link resolveOwnedLiveSubagent}, also accepting a running agent an extension runs elsewhere, which has no local
 * session and is reached through its job and bus receiver instead. A local spawn still opening its session is not
 * accepted.
 */
export function resolveOwnedRunningSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
): AgentRef | undefined {
	const snapshot = subagentRegistry.getSubagents().find(candidate => candidate.id === subagentId);
	// Progress can briefly report a terminal status before the terminal
	// lifecycle frame prunes the snapshot; treat that as not running.
	if ((snapshot?.status !== "running" && snapshot?.status !== "pending") || !snapshot.sessionFile) return undefined;
	const ref = AgentRegistry.global().get(subagentId);
	if (ref?.kind !== "sub" || ref.status !== "running" || ref.sessionFile !== snapshot.sessionFile) return undefined;
	return ref.session || ref.runsElsewhere ? ref : undefined;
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

/**
 * Fail-closed check for steering or reviving `subagentId` under `read-only-strict`.
 * Live children are verified against their registered active tool names; parked or
 * out-of-process children without a verified live tool allowlist are refused.
 */
export function strictSubagentViolation(subagentId: string, ref: AgentRef | undefined): string | null {
	if (!ref) return null;
	const agentName = ref.history?.agent ?? subagentId;
	if (ref.runsElsewhere) {
		return `Write policy read-only-strict refuses subagent "${agentName}" because it runs outside this process with an unverified tool surface.`;
	}
	if (ref.history?.branchName || ref.history?.patchPath) {
		return strictReadOnlyViolation(agentName, undefined, true);
	}
	if (ref.session) {
		const live = ref.session as {
			writePolicy?: string;
			isStrictReadOnlyChild?: boolean;
			agent?: { state?: { tools?: readonly { name: string }[] } };
			getAllToolNames?: () => string[];
		};
		if (live.writePolicy !== "read-only-strict" || live.isStrictReadOnlyChild !== true) {
			return `Write policy read-only-strict refuses subagent "${agentName}" because its session is not locked as a strict read-only child.`;
		}
		const activeNames = live.agent?.state?.tools?.map(tool => tool.name);
		const registeredNames = live.getAllToolNames?.();
		if (!activeNames || !registeredNames) {
			return `Write policy read-only-strict refuses subagent "${agentName}" because its full tool surface could not be verified.`;
		}
		const union = [...new Set([...activeNames, ...registeredNames])];
		return strictReadOnlyViolation(agentName, union, false);
	}
	return `Write policy read-only-strict refuses reviving subagent "${agentName}" because its tool allowlist is not verified read-only.`;
}
