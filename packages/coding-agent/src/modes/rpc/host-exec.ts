/**
 * Bidirectional host-execution bridge for native Antigravity subagents (Plan 094 Phase 2).
 *
 * Reuses `registerHostRequest` from `./host-request` so pending round trips settle at most once
 * and abort cleanly with an explicit `op: "cancel"` frame. Enabled on paired protocol-2
 * workers (including execution roots) after the host sends `host_exec_reply { state: "enabled", hostExec: 1, capToken }`.
 *
 * Cross-file callers: `rpc-mode.ts`, `task/managed/roots.ts`, `task/managed/dispatch.ts`,
 * `task/managed/host-exec-runner.ts`, `thread/executor-routing.ts`, `thread/services/executor.ts`.
 */
import { Snowflake } from "@oh-my-pi/pi-utils";
import { type HostRequestHandlers, registerHostRequest } from "./host-request";

/** Timeout for host-side live Antigravity inventory pull. */
export const HOST_EXEC_INVENTORY_TIMEOUT_MS = 25_000;
/** Timeout for host-side pre-spend target preparation. */
export const HOST_EXEC_PREPARE_TIMEOUT_MS = 15_000;

export interface RpcHostExecOffer {
	harness: "antigravity";
	route: string;
	displayName: string;
	levels: string[];
	pool: string | null;
}

export interface RpcHostExecServed {
	route: string;
	level?: string;
	pool?: string | null;
	attestation: "runtime-readback";
	rawStopReason?: string | null;
	isFallback?: boolean;
}

export interface RpcHostExecDiff {
	path: string;
	oldText?: string | null;
	newText: string;
}

export interface RpcHostExecUsage {
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface RpcHostExecPrepareParams {
	requestKey: string;
	root: string;
	call: string;
	item: string;
	attempt: number;
	agent: string;
	route: string;
	level?: string;
	pool: string | null;
	readOnly: boolean;
	cwd: string;
	reviewPaths?: string[];
}

export interface RpcHostExecRunParams extends RpcHostExecPrepareParams {
	childId: string;
	parentToolCallId?: string;
	description?: string;
	prompt: string;
	maxRuntimeMs?: number;
}

export type RpcHostExecRequest =
	| { type: "host_exec_request"; id: string; op: "inventory"; harness: "antigravity" }
	| ({
			type: "host_exec_request";
			id: string;
			op: "prepare";
			capToken: string;
			harness: "antigravity";
	  } & RpcHostExecPrepareParams)
	| ({
			type: "host_exec_request";
			id: string;
			op: "run";
			capToken: string;
			harness: "antigravity";
	  } & RpcHostExecRunParams)
	| { type: "host_exec_request"; id: string; op: "cancel"; targetId: string; requestKey?: string };

export type RpcHostExecEnabledReply = {
	type: "host_exec_reply";
	id: string;
	state: "enabled";
	hostExec: 1;
	capToken: string;
};

export type RpcHostExecOfferedReply = {
	type: "host_exec_reply";
	id: string;
	state: "offered";
	capToken: string;
	offers: RpcHostExecOffer[];
	error?: string;
};

export type RpcHostExecPreparedReply = {
	type: "host_exec_reply";
	id: string;
	state: "prepared";
	ok: boolean;
	error?: string;
};

export type RpcHostExecStartedReply = {
	type: "host_exec_reply";
	id: string;
	state: "started";
	nativeSessionId?: string;
	spendPossible?: boolean;
};

export type RpcHostExecTerminalReply = {
	type: "host_exec_reply";
	id: string;
	state: "terminal";
	status: "completed" | "failed" | "cancelled" | "interrupted";
	spendPossible: boolean;
	nativeSessionId?: string;
	configuredRoute?: string;
	rawStopReason?: string | null;
	output?: string;
	error?: string;
	served?: RpcHostExecServed;
	diffs?: RpcHostExecDiff[];
	usage?: RpcHostExecUsage;
};

export type RpcHostExecReply =
	| RpcHostExecEnabledReply
	| RpcHostExecOfferedReply
	| RpcHostExecPreparedReply
	| RpcHostExecStartedReply
	| RpcHostExecTerminalReply;

export interface HostExecRunCallbacks {
	onStarted?: (frame: RpcHostExecStartedReply) => void;
}

/** Session-scoped host-execution transport implemented directly on main and proxied from worker threads. */
export interface HostExecClient {
	readonly isEnabled: boolean;
	readonly capToken: string | undefined;
	inventory(signal?: AbortSignal): Promise<RpcHostExecOfferedReply>;
	prepare(params: RpcHostExecPrepareParams, signal?: AbortSignal): Promise<RpcHostExecPreparedReply>;
	run(
		params: RpcHostExecRunParams,
		callbacks?: HostExecRunCallbacks,
		signal?: AbortSignal,
	): Promise<RpcHostExecTerminalReply>;
	cancel(targetId: string, requestKey?: string): void;
}

type PendingHostExecRequest = HostRequestHandlers<RpcHostExecReply> & {
	op: "inventory" | "prepare" | "run";
	requestKey?: string;
	clearTimer: () => void;
	onStarted?: (frame: RpcHostExecStartedReply) => void;
};

/** Structural guard for inbound `host_exec_reply` frames coming from the host. */
export function isRpcHostExecReply(value: unknown): value is RpcHostExecReply {
	if (!value || typeof value !== "object") return false;
	const frame = value as { type?: unknown; id?: unknown; state?: unknown };
	return (
		frame.type === "host_exec_reply" &&
		typeof frame.id === "string" &&
		(frame.state === "enabled" ||
			frame.state === "offered" ||
			frame.state === "prepared" ||
			frame.state === "started" ||
			frame.state === "terminal")
	);
}

/** Main-thread RPC bridge owning one session's `host_exec_request` / `host_exec_reply` traffic. */
export class RpcHostExecBridge implements HostExecClient {
	readonly #output: (frame: RpcHostExecRequest) => void;
	readonly #pending = new Map<string, PendingHostExecRequest>();
	#enabled: boolean;
	#capToken: string | undefined;
	#closedError: Error | undefined;
	#preparedKeys = new Set<string>();

	constructor(
		output: (frame: RpcHostExecRequest) => void,
		options?: { initiallyEnabled?: boolean; capToken?: string },
	) {
		this.#output = output;
		this.#enabled = options?.initiallyEnabled === true;
		this.#capToken = options?.capToken;
	}

	get isEnabled(): boolean {
		return this.#enabled && this.#closedError === undefined;
	}

	get capToken(): string | undefined {
		return this.#capToken;
	}

	/** Handle an inbound `host_exec_reply` frame from the host. */
	handleReply(frame: RpcHostExecReply): boolean {
		if (frame.state === "enabled") {
			if (frame.hostExec === 1 && typeof frame.capToken === "string" && frame.capToken.length > 0 && !this.#closedError) {
				this.#enabled = true;
				this.#capToken = frame.capToken;
			}
			return true;
		}
		const pending = this.#pending.get(frame.id);
		if (!pending) return false;
		if (frame.state === "started") {
			if (pending.op === "run") {
				pending.onStarted?.(frame);
			}
			return true;
		}
		const expectedState =
			pending.op === "inventory" ? "offered" : pending.op === "prepare" ? "prepared" : "terminal";
		if (frame.state !== expectedState) {
			pending.clearTimer();
			pending.reject(
				new Error(`Host exec protocol mismatch: expected ${expectedState} for ${pending.op}, got ${frame.state}`),
			);
			return true;
		}
		if (frame.state === "offered" && typeof frame.capToken === "string" && frame.capToken.length > 0) {
			this.#capToken = frame.capToken;
		}
		if (frame.state === "prepared" && pending.requestKey) {
			if (frame.ok) this.#preparedKeys.add(pending.requestKey);
			else this.#preparedKeys.delete(pending.requestKey);
		}
		pending.clearTimer();
		pending.resolve(frame);
		return true;
	}

	inventory(signal?: AbortSignal): Promise<RpcHostExecOfferedReply> {
		if (!this.isEnabled) {
			return Promise.reject(this.#closedError ?? new Error("Host execution is not enabled for this session."));
		}
		return this.#dispatch(
			"inventory",
			HOST_EXEC_INVENTORY_TIMEOUT_MS,
			undefined,
			undefined,
			id => ({ type: "host_exec_request", id, op: "inventory", harness: "antigravity" }),
			signal,
		) as Promise<RpcHostExecOfferedReply>;
	}

	prepare(params: RpcHostExecPrepareParams, signal?: AbortSignal): Promise<RpcHostExecPreparedReply> {
		if (!this.isEnabled || !this.#capToken) {
			return Promise.reject(this.#closedError ?? new Error("Host execution capability token is unavailable."));
		}
		const capToken = this.#capToken;
		return this.#dispatch(
			"prepare",
			HOST_EXEC_PREPARE_TIMEOUT_MS,
			params.requestKey,
			undefined,
			id => ({ type: "host_exec_request", id, op: "prepare", capToken, harness: "antigravity", ...params }),
			signal,
		) as Promise<RpcHostExecPreparedReply>;
	}

	run(
		params: RpcHostExecRunParams,
		callbacks?: HostExecRunCallbacks,
		signal?: AbortSignal,
	): Promise<RpcHostExecTerminalReply> {
		if (!this.isEnabled || !this.#capToken) {
			return Promise.reject(this.#closedError ?? new Error("Host execution capability token is unavailable."));
		}
		const capToken = this.#capToken;
		return this.#dispatch(
			"run",
			undefined,
			params.requestKey,
			callbacks?.onStarted,
			id => ({ type: "host_exec_request", id, op: "run", capToken, harness: "antigravity", ...params }),
			signal,
		) as Promise<RpcHostExecTerminalReply>;
	}

	cancel(targetId: string, requestKey?: string): void {
		if (requestKey) this.#preparedKeys.delete(requestKey);
		this.#preparedKeys.delete(targetId);
		if (this.#closedError) return;
		try {
			this.#output({
				type: "host_exec_request",
				id: Snowflake.next() as string,
				op: "cancel",
				targetId,
				...(requestKey ? { requestKey } : {}),
			});
		} catch {}
	}

	close(message = "Host exec bridge closed"): void {
		this.#enabled = false;
		const error = new Error(message);
		if (!this.#closedError) this.#closedError = error;
		const entries = Array.from(this.#pending.entries());
		this.#pending.clear();
		const preparedKeys = Array.from(this.#preparedKeys);
		this.#preparedKeys.clear();
		const cancelledKeys = new Set<string>();
		for (const [id, entry] of entries) {
			if (entry.op === "prepare" || entry.op === "run") {
				if (entry.requestKey) cancelledKeys.add(entry.requestKey);
				try {
					this.#output({
						type: "host_exec_request",
						id: Snowflake.next() as string,
						op: "cancel",
						targetId: id,
						...(entry.requestKey ? { requestKey: entry.requestKey } : {}),
					});
				} catch {}
			}
			entry.clearTimer();
			entry.reject(this.#closedError);
		}
		for (const key of preparedKeys) {
			if (cancelledKeys.has(key)) continue;
			try {
				this.#output({
					type: "host_exec_request",
					id: Snowflake.next() as string,
					op: "cancel",
					targetId: key,
					requestKey: key,
				});
			} catch {}
		}
	}

	#dispatch(
		op: "inventory" | "prepare" | "run",
		timeoutMs: number | undefined,
		requestKey: string | undefined,
		onStarted: ((frame: RpcHostExecStartedReply) => void) | undefined,
		buildFrame: (id: string) => RpcHostExecRequest,
		signal: AbortSignal | undefined,
	): Promise<RpcHostExecReply> {
		if (signal?.aborted) {
			if (op === "run" && requestKey) this.cancel(requestKey, requestKey);
			return Promise.reject(new Error(`Host exec ${op} was aborted before dispatch.`));
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const clearTimer = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};
		let entryHandlers: HostRequestHandlers<RpcHostExecReply> | undefined;
		const { id, promise } = registerHostRequest<RpcHostExecReply, PendingHostExecRequest>(
			this.#pending,
			signal,
			handlers => {
				entryHandlers = {
					resolve: value => {
						clearTimer();
						handlers.resolve(value);
					},
					reject: error => {
						clearTimer();
						handlers.reject(error);
					},
				};
				return {
					op,
					requestKey,
					clearTimer,
					onStarted,
					...entryHandlers,
				};
			},
			targetId => {
				clearTimer();
				this.cancel(targetId, requestKey);
				return new Error(`Host exec ${op} was aborted.`);
			},
		);
		if (timeoutMs !== undefined) {
			timer = setTimeout(() => {
				try {
					this.cancel(id, requestKey);
				} finally {
					entryHandlers?.reject(new Error(`Host exec ${op} timed out after ${timeoutMs} ms.`));
				}
			}, timeoutMs);
			timer.unref?.();
		}
		try {
			this.#output(buildFrame(id));
			if (op === "run" && requestKey) this.#preparedKeys.delete(requestKey);
		} catch (error) {
			clearTimer();
			entryHandlers?.reject(error instanceof Error ? error : new Error("Host execution request could not be sent."));
		}
		return promise;
	}
}
