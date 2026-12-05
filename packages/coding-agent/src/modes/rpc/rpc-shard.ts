/**
 * `--mode rpc-shard`: one engine process hosting up to {@link SHARD_MAX_SESSIONS} independent `rpc-ui`
 * sessions over one stdio channel.
 *
 * Every session speaks the unchanged `rpc-ui` protocol (`serveRpcSession`, the same handlers `runRpcMode`
 * runs) inside an envelope: each line the host sends or receives carries the sessions's id as a top-level
 * `session` string, and nothing else about the frame changes. The shard adds five commands of its own
 * (`shard_open`, `shard_close`, `shard_status`, `shard_shutdown`, and the `shard_ready` and
 * `shard_session_ended` frames); see `README`-level contract in {@link ShardSessionSpec} and
 * `Notes/057-shard.md`.
 *
 * Isolation is by scope, not by trust: every unit of work a session starts runs inside
 * `withShardSession` and `withShardSettings`, so process-wide lookups of the project directory and of the
 * global settings answer for that session (or throw), and a session's end, stop or crash is its own.
 */
import {
	currentShardSession,
	logger,
	postmortem,
	type ShardSessionScope,
	shardProjectDirFallbackCount,
	shardProjectDirFallbackSites,
	withShardSession,
} from "@oh-my-pi/pi-utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { Writable } from "node:stream";
import { withShardSettings } from "../../config/settings";
import type { AgentSession } from "../../session/agent-session";
import type { ExtensionUIContext } from "../../extensibility/extensions/types";
import type { EventBus } from "../../utils/event-bus";
import type { MCPManager } from "../../mcp/manager";
import { MAX_RPC_FRAME_BYTES } from "./rpc-frame";
import { claimRpcInput, readRpcInputFrames } from "./rpc-input";
import { RpcOutputWriter } from "./rpc-output";
import { type RpcModeOptions, serveRpcSession } from "./rpc-mode";

/** Sessions one shard hosts at most. The owner accepted K = 8 (Plan 057). */
export const SHARD_MAX_SESSIONS = 8;
/** Wire version of the shard envelope and its own commands. */
export const SHARD_PROTOCOL_VERSION = 1;
/** Bytes the envelope adds to a physical line: `{"session":"` + id (≤ 64) + `",`, with headroom. */
export const SHARD_ENVELOPE_RESERVE_BYTES = 128;
/** A client-chosen session id: 1-64 of these characters. */
export const SHARD_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
/** How long `shard_close` waits for a session's teardown before answering `close_timeout`. */
export const SHARD_CLOSE_TIMEOUT_MS = 20_000;

/** What a client supplies when it opens a session (`shard_open`, besides `session` and `id`). */
export interface ShardSessionSpec {
	/** Absolute working directory of this session's tools. Required; it must exist. */
	cwd: string;
	/**
	 * Environment layered over the shard's own for commands this session runs: bash (tool and `bash`
	 * command), eval `sh()`, and the Python and JS eval kernels it starts. Values are strings; a blank
	 * string is how a variable is emptied. Other children (LSP, MCP servers, browser) inherit the shard's
	 * environment, which is part of the generation.
	 */
	env?: Record<string, string>;
	/** Model for the new session, as `{ provider, modelId }`; default: the generation's default. */
	model?: { provider: string; modelId: string };
	/** `tools.approvalMode` for this session. */
	approvalMode?: "always-ask" | "always-ask-cached" | "write" | "yolo";
	/** Dotted settings keys applied over this session's own settings (host authority, not persisted). */
	settings?: Record<string, unknown>;
	/** Directory the new session's transcript is created in; default: derived from `cwd`. */
	sessionDir?: string;
}

/** What a shard session factory returns: the session and what `serveRpcSession` needs beside it. */
export interface ShardSessionHandle {
	session: AgentSession;
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	subagentEventBus?: EventBus;
	mcpManager?: MCPManager;
	/** Set when the session started on another model than the one it asked for. */
	modelFallbackMessage?: string;
}

/** Builds one session for `spec`. Runs inside the session's scope; must not touch process-wide state. */
export type ShardSessionFactory = (spec: ShardSessionSpec, shardSessionId: string) => Promise<ShardSessionHandle>;

export interface RpcShardOptions {
	factory: ShardSessionFactory;
	/** Default {@link SHARD_MAX_SESSIONS}. */
	maxSessions?: number;
	/** Default: the process's stdin, claimed. */
	input?: ReadableStream<Uint8Array>;
	/** Default: the process's stdout, with every other writer of `process.stdout` detoured to stderr. */
	output?: Writable;
	/** Echoed in `shard_ready`: the generation this shard serves (engine build, key digest, config digest). */
	generation?: Record<string, unknown>;
	/** Ends the process. Default: native exit through postmortem; tests substitute. */
	exit?: (code: number) => never;
	/** Language the parser applies; defaults to the process engine version. */
	engineVersion?: string;
}

type EntryState = "opening" | "open" | "closing" | "ended";

interface ShardEntry {
	id: string;
	state: EntryState;
	scope: ShardSessionScope;
	spec: ShardSessionSpec;
	feed: SessionFeed;
	handle?: ShardSessionHandle;
	openedAt: number;
	/** Resolves when the session's teardown finished and its slot was released. */
	ended: Promise<void>;
	markEnded: () => void;
	closeRequested: boolean;
	/** Set when an uncaught exception escaped from work this session started: how it ends. */
	fault?: Error;
	/** Why the session ended, once it did. */
	endReason?: ShardEndReason;
}

/** Why a session ended, as reported in `shard_session_ended`. */
export type ShardEndReason =
	/** `shard_close`, `shard_shutdown` or the input ending. */
	| "closed"
	/** The session asked for it (an extension's `ctx.shutdown()`). */
	| "shutdown"
	/** An uncaught exception escaped from this session's work. */
	| "fault"
	/** Teardown reported an unrecoverable store failure. */
	| "store_failure";

/** Per-session command source: frames pushed by the router reach the session's `receiveFrame`. */
class SessionFeed {
	#listener: ((frame: unknown) => void) | undefined;
	#held: unknown[] = [];
	#ended = false;
	readonly #endedPromise = Promise.withResolvers<void>();

	/** The `RpcSessionTransport.frames` implementation. */
	readonly frames = (onFrame: (frame: unknown) => void, _onParseError: (message: string) => void): Promise<void> => {
		this.#listener = onFrame;
		const held = this.#held;
		this.#held = [];
		for (const frame of held) onFrame(frame);
		return this.#endedPromise.promise;
	};

	push(frame: unknown): void {
		if (this.#ended) return;
		if (this.#listener) this.#listener(frame);
		else this.#held.push(frame);
	}

	/** The frames received before the session started serving, taken once (for error answers). */
	takeHeld(): unknown[] {
		const held = this.#held;
		this.#held = [];
		return held;
	}

	end(): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#endedPromise.resolve();
	}
}

/** Adds `"session":"<id>"` as the first key of each physical line; byte-for-byte otherwise. */
function* envelope(id: string, lines: Iterable<string>): Generator<string> {
	const prefix = `{"session":${JSON.stringify(id)}`;
	for (const line of lines) {
		// Every frame is a JSON object, so a line starts with `{`; `{}` needs no comma.
		yield line.charCodeAt(1) === 125 /* } */ ? prefix + line.slice(1) : `${prefix},${line.slice(1)}`;
	}
}

function sessionIdOf(frame: Record<string, unknown>): string | undefined {
	return typeof frame.session === "string" ? frame.session : undefined;
}

/** The shard host: routes enveloped frames to sessions and owns the single output channel. */
export class RpcShardServer {
	readonly #factory: ShardSessionFactory;
	readonly #max: number;
	readonly #sessions = new Map<string, ShardEntry>();
	readonly #writer: Pick<RpcOutputWriter, "write" | "close">;
	readonly #exit: (code: number) => never;
	readonly #generation: Record<string, unknown> | undefined;
	readonly #startedAt = Date.now();
	readonly #engineVersion: string | undefined;
	readonly #input: ReadableStream<Uint8Array>;
	#shuttingDown = false;
	#done = Promise.withResolvers<number>();
	#unsubscribeUncaught: (() => void) | undefined;

	constructor(options: RpcShardOptions, writer: Pick<RpcOutputWriter, "write" | "close">, input: ReadableStream<Uint8Array>) {
		this.#factory = options.factory;
		this.#max = options.maxSessions ?? SHARD_MAX_SESSIONS;
		this.#writer = writer;
		this.#input = input;
		this.#generation = options.generation;
		this.#engineVersion = options.engineVersion;
		this.#exit = options.exit ?? ((code: number) => postmortem.exitProcess(code, { emitExitEvent: true }));
	}

	/** Frames of the shard itself (no `session`), or one session's frame when `session` is given. */
	#emit(frame: object, session?: string): void {
		const line = `${JSON.stringify(frame)}\n`;
		this.#writer.write(session === undefined ? [line] : envelope(session, [line]));
	}

	#respond(
		command: string,
		id: string | undefined,
		session: string | undefined,
		result: { success: true; data?: object } | { success: false; error: string; code: string; data?: object },
	): void {
		this.#emit(
			{
				...(id === undefined ? {} : { id }),
				type: "response",
				command,
				...result,
			},
			session,
		);
	}

	/** Serve until the input ends or `shard_shutdown`; resolves with the process exit code. */
	async run(): Promise<number> {
		this.#unsubscribeUncaught = postmortem.interceptUncaughtExceptions(error => this.#attributeFault(error));
		this.#emit({
			type: "shard_ready",
			shardProtocolVersion: SHARD_PROTOCOL_VERSION,
			maxSessions: this.#max,
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			envelopeReserveBytes: SHARD_ENVELOPE_RESERVE_BYTES,
			pid: process.pid,
			...(this.#engineVersion ? { engineVersion: this.#engineVersion } : {}),
			...(this.#generation ? { generation: this.#generation } : {}),
		});
		void readRpcInputFrames(
			this.#input,
			frame => this.#route(frame),
			message => this.#emit({ type: "shard_error", code: "parse", error: message }),
		).then(
			() => void this.#shutdown("input_ended"),
			error => {
				logger.error("Shard input failed", { error: String(error) });
				void this.#shutdown("input_failed");
			},
		);
		return this.#done.promise;
	}

	/** The output channel failed: nobody is listening, so stop every session and end. */
	failOutput(failure: unknown): void {
		logger.error("Shard output delivery failed", { error: String(failure) });
		void this.#stopAll().finally(() => this.#finish(1));
	}

	#route(frame: unknown): void {
		if (!isRecord(frame)) {
			this.#emit({ type: "shard_error", code: "invalid_frame", error: "Frame must be a JSON object" });
			return;
		}
		const type = frame.type;
		const id = typeof frame.id === "string" ? frame.id : undefined;
		if (typeof type !== "string") {
			this.#respond("unknown", id, sessionIdOf(frame), {
				success: false,
				error: "Frame has no string `type`",
				code: "invalid_frame",
			});
			return;
		}
		if (type.startsWith("shard_")) {
			void this.#shardCommand(type, frame, id).catch(error => {
				logger.error("Shard command failed", { type, error: String(error) });
				this.#respond(type, id, sessionIdOf(frame), {
					success: false,
					error: error instanceof Error ? error.message : String(error),
					code: "internal",
				});
			});
			return;
		}
		const sessionId = sessionIdOf(frame);
		if (sessionId === undefined) {
			this.#respond(type, id, undefined, {
				success: false,
				error: "Frame has no `session`: every non-shard frame addresses one session",
				code: "missing_session",
			});
			return;
		}
		const entry = this.#sessions.get(sessionId);
		if (!entry || entry.state === "ended") {
			this.#respond(type, id, sessionId, {
				success: false,
				error: `No open session ${sessionId}`,
				code: "unknown_session",
			});
			return;
		}
		if (entry.state === "closing") {
			this.#respond(type, id, sessionId, {
				success: false,
				error: `Session ${sessionId} is closing`,
				code: "session_closing",
			});
			return;
		}
		delete frame.session;
		withShardSession(entry.scope, () => entry.feed.push(frame));
	}

	async #shardCommand(type: string, frame: Record<string, unknown>, id: string | undefined): Promise<void> {
		switch (type) {
			case "shard_open":
				return this.#open(frame, id);
			case "shard_close":
				return this.#close(frame, id);
			case "shard_status":
				this.#respond(type, id, undefined, { success: true, data: this.#status() });
				return;
			case "shard_shutdown":
				this.#respond(type, id, undefined, { success: true });
				void this.#shutdown("shard_shutdown");
				return;
			default:
				this.#respond(type, id, sessionIdOf(frame), {
					success: false,
					error: `Unknown shard command: ${type}`,
					code: "unknown_command",
				});
		}
	}

	#status(): object {
		return {
			pid: process.pid,
			maxSessions: this.#max,
			...(this.#generation ? { generation: this.#generation } : {}),
			uptimeMs: Date.now() - this.#startedAt,
			projectDirFallbacks: shardProjectDirFallbackCount(),
			projectDirFallbackSites: shardProjectDirFallbackSites(),
			sessions: [...this.#sessions.values()].map(entry => ({
				session: entry.id,
				state: entry.state,
				cwd: entry.scope.cwd,
				openedAt: entry.openedAt,
				...(entry.handle
					? {
							sessionId: entry.handle.session.sessionId,
							sessionFile: entry.handle.session.sessionFile ?? null,
							isStreaming: entry.handle.session.isStreaming,
						}
					: {}),
			})),
		};
	}

	#parseSpec(frame: Record<string, unknown>): ShardSessionSpec | string {
		const { cwd, env, model, approvalMode, settings, sessionDir } = frame;
		if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) {
			return "`cwd` must be an absolute path";
		}
		if (env !== undefined) {
			if (!isRecord(env) || !Object.values(env).every(value => typeof value === "string")) {
				return "`env` must map names to strings";
			}
			if (Object.keys(env).some(name => !name || name.includes("=") || name.includes("\0"))) {
				return "`env` has an invalid variable name";
			}
		}
		if (model !== undefined) {
			if (!isRecord(model) || typeof model.provider !== "string" || typeof model.modelId !== "string") {
				return "`model` must be { provider, modelId }";
			}
		}
		if (
			approvalMode !== undefined &&
			approvalMode !== "always-ask" &&
			approvalMode !== "always-ask-cached" &&
			approvalMode !== "write" &&
			approvalMode !== "yolo"
		) {
			return "`approvalMode` is not a supported mode";
		}
		if (settings !== undefined && !isRecord(settings)) return "`settings` must be an object of dotted keys";
		if (sessionDir !== undefined && (typeof sessionDir !== "string" || !sessionDir.startsWith("/"))) {
			return "`sessionDir` must be an absolute path";
		}
		return {
			cwd,
			...(env === undefined ? {} : { env: { ...(env as Record<string, string>) } }),
			...(model === undefined ? {} : { model: model as ShardSessionSpec["model"] }),
			...(approvalMode === undefined ? {} : { approvalMode }),
			...(settings === undefined ? {} : { settings: { ...settings } }),
			...(sessionDir === undefined ? {} : { sessionDir }),
		};
	}

	async #open(frame: Record<string, unknown>, id: string | undefined): Promise<void> {
		const sessionId = sessionIdOf(frame);
		const fail = (error: string, code: string, data?: object): void =>
			this.#respond("shard_open", id, sessionId, { success: false, error, code, ...(data ? { data } : {}) });
		if (sessionId === undefined || !SHARD_SESSION_ID_PATTERN.test(sessionId)) {
			fail("`session` must be 1-64 characters of A-Z a-z 0-9 . _ : -", "invalid_session_id");
			return;
		}
		if (this.#shuttingDown) {
			fail("The shard is shutting down", "shutting_down");
			return;
		}
		if (this.#sessions.has(sessionId)) {
			fail(`Session ${sessionId} already exists`, "session_exists");
			return;
		}
		const spec = this.#parseSpec(frame);
		if (typeof spec === "string") {
			fail(spec, "invalid_spec");
			return;
		}
		// A session that is still closing keeps its slot until its teardown finished.
		if (this.#sessions.size >= this.#max) {
			fail(`The shard hosts ${this.#max} sessions already`, "shard_full", {
				maxSessions: this.#max,
				open: this.#sessions.size,
			});
			return;
		}
		const ended = Promise.withResolvers<void>();
		const entry: ShardEntry = {
			id: sessionId,
			state: "opening",
			scope: { sessionId, cwd: spec.cwd, ...(spec.env ? { env: spec.env } : {}) },
			spec,
			feed: new SessionFeed(),
			openedAt: Date.now(),
			ended: ended.promise,
			markEnded: ended.resolve,
			closeRequested: false,
		};
		this.#sessions.set(sessionId, entry);
		let handle: ShardSessionHandle;
		try {
			handle = await withShardSession(entry.scope, () => this.#factory(spec, sessionId));
		} catch (error) {
			const held = entry.feed.takeHeld();
			this.#release(entry);
			const message = error instanceof Error ? error.message : String(error);
			fail(message, "open_failed");
			for (const pending of held) {
				if (!isRecord(pending) || typeof pending.type !== "string") continue;
				this.#respond(pending.type, typeof pending.id === "string" ? pending.id : undefined, sessionId, {
					success: false,
					error: `Session ${sessionId} failed to open: ${message}`,
					code: "open_failed",
				});
			}
			return;
		}
		entry.handle = handle;
		if (entry.closeRequested || this.#shuttingDown) {
			// Closed while it was opening: the factory's result goes straight back.
			await handle.session.dispose().catch(() => {});
			this.#release(entry);
			fail("The session was closed while it opened", "closed_while_opening");
			return;
		}
		entry.state = "open";
		this.#respond("shard_open", id, sessionId, {
			success: true,
			data: {
				cwd: spec.cwd,
				pid: process.pid,
				sessionId: handle.session.sessionId,
				sessionFile: handle.session.sessionFile ?? null,
				maxSessions: this.#max,
				...(handle.modelFallbackMessage ? { modelFallbackMessage: handle.modelFallbackMessage } : {}),
			},
		});
		this.#serve(entry, handle);
	}

	#serve(entry: ShardEntry, handle: ShardSessionHandle): void {
		const options: RpcModeOptions = {
			setToolUIContext: handle.setToolUIContext,
			subagentEventBus: handle.subagentEventBus,
			mcpManager: handle.mcpManager,
			transport: {
				output: {
					write: lines => {
						// Nothing a finished session emits late may follow its `shard_session_ended`.
						if (entry.state === "ended") return;
						this.#writer.write(envelope(entry.id, lines));
					},
				},
				frames: entry.feed.frames,
				reserveBytes: SHARD_ENVELOPE_RESERVE_BYTES,
			},
		};
		const run = withShardSession(entry.scope, () =>
			withShardSettings(handle.session.settings, () => serveRpcSession(handle.session, options)),
		);
		run.then(
			code => this.#sessionEnded(entry, code, code === 0 ? (entry.closeRequested ? "closed" : "shutdown") : "store_failure"),
			error => {
				logger.error("Shard session failed", { session: entry.id, error: String(error) });
				this.#sessionEnded(entry, 1, "fault", error);
			},
		);
	}

	/** The session's slot is free once its teardown finished. */
	#sessionEnded(entry: ShardEntry, exitCode: number, reason: ShardEndReason, error?: unknown): void {
		if (entry.state === "ended") return;
		// A fault the session was attributed outranks the clean end its teardown then reports.
		const fault = entry.fault;
		const finalReason = fault ? "fault" : reason;
		const finalError = fault ?? error;
		entry.state = "ended";
		entry.endReason = finalReason;
		entry.feed.end();
		this.#emit(
			{
				type: "shard_session_ended",
				reason: finalReason,
				exitCode: fault ? 1 : exitCode,
				...(finalError === undefined
					? {}
					: { error: finalError instanceof Error ? finalError.message : String(finalError) }),
			},
			entry.id,
		);
		this.#release(entry);
	}

	#release(entry: ShardEntry): void {
		if (this.#sessions.get(entry.id) === entry) this.#sessions.delete(entry.id);
		entry.markEnded();
	}

	/** Stops one session the way a signal stops a worker: dispose (aborts turns, tools, jobs), then end its input. */
	async #stopEntry(entry: ShardEntry): Promise<void> {
		entry.closeRequested = true;
		if (entry.state === "ended") return;
		if (entry.state === "opening") {
			entry.state = "closing";
			return;
		}
		entry.state = "closing";
		entry.feed.end();
		const handle = entry.handle;
		if (handle) {
			await withShardSession(entry.scope, () => withShardSettings(handle.session.settings, () => handle.session.dispose())).catch(
				error => logger.warn("Shard session dispose failed", { session: entry.id, error: String(error) }),
			);
		}
	}

	async #close(frame: Record<string, unknown>, id: string | undefined): Promise<void> {
		const sessionId = sessionIdOf(frame);
		const entry = sessionId === undefined ? undefined : this.#sessions.get(sessionId);
		if (!entry || entry.state === "ended") {
			this.#respond("shard_close", id, sessionId, {
				success: false,
				error: `No open session ${sessionId}`,
				code: "unknown_session",
			});
			return;
		}
		const requested = frame.timeoutMs;
		const timeoutMs = typeof requested === "number" && requested > 0 ? Math.min(requested, 120_000) : SHARD_CLOSE_TIMEOUT_MS;
		const stopped = this.#stopEntry(entry);
		const timedOut = await Promise.race([
			Promise.all([stopped, entry.ended]).then(() => false),
			Bun.sleep(timeoutMs).then(() => true),
		]);
		if (timedOut) {
			// The session still holds its slot and whatever it was waiting on: say so, never claim it ended.
			this.#respond("shard_close", id, entry.id, {
				success: false,
				error: `Session ${entry.id} did not finish tearing down within ${timeoutMs} ms`,
				code: "close_timeout",
			});
			return;
		}
		this.#respond("shard_close", id, entry.id, { success: true, data: { reason: entry.endReason ?? "closed" } });
	}

	async #stopAll(): Promise<void> {
		await Promise.all([...this.#sessions.values()].map(entry => this.#stopEntry(entry)));
		await Promise.race([Promise.all([...this.#sessions.values()].map(entry => entry.ended)), Bun.sleep(SHARD_CLOSE_TIMEOUT_MS)]);
	}

	async #shutdown(reason: string): Promise<void> {
		if (this.#shuttingDown) return;
		this.#shuttingDown = true;
		logger.debug("Shard shutting down", { reason });
		await this.#stopAll();
		try {
			await this.#writer.close();
		} catch (error) {
			logger.warn("Shard output close failed", { error: String(error) });
		}
		this.#finish(0);
	}

	#finish(code: number): void {
		this.#unsubscribeUncaught?.();
		this.#unsubscribeUncaught = undefined;
		this.#done.resolve(code);
	}

	/**
	 * An uncaught exception from work scoped to one session ends that session only. One that escaped from
	 * outside every session scope cannot be attributed: it stays fatal for the shard.
	 */
	#attributeFault(error: Error): boolean {
		const scope = currentShardSession();
		const entry = scope ? this.#sessions.get(scope.sessionId) : undefined;
		if (!entry || entry.state === "ended") return false;
		logger.error("Uncaught exception in a shard session; ending it", { session: entry.id, err: error });
		this.#emit({ type: "notice", level: "error", message: `Session crashed: ${error.message}`, source: "shard" }, entry.id);
		entry.fault ??= error;
		void this.#stopEntry(entry).finally(() => this.#sessionEnded(entry, 1, "fault", error));
		return true;
	}
}

/**
 * Serve the shard over the process's stdio until its input ends. Never returns: ends the process.
 */
export async function runRpcShard(options: RpcShardOptions & { isolateStdout?: () => Writable }): Promise<never> {
	const input = options.input ?? claimRpcInput();
	const output = options.output ?? options.isolateStdout?.() ?? process.stdout;
	// The server is created after its writer; the writer's failure handler reaches it through this slot.
	let server: RpcShardServer | undefined;
	const writer = new RpcOutputWriter(output, failure => server?.failOutput(failure));
	server = new RpcShardServer(options, writer, input);
	const code = await server.run();
	const exit = options.exit ?? ((exitCode: number) => postmortem.exitProcess(exitCode, { emitExitEvent: true }));
	return exit(code);
}
