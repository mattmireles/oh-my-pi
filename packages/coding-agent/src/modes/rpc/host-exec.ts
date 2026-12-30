/**
 * Bidirectional host-execution bridge for native Antigravity subagents (Plan 094 Phase 2).
 *
 * Reuses `registerHostRequest` from `./host-request` so pending round trips settle at most once
 * and abort cleanly with an explicit `op: "cancel"` frame. Enabled on paired protocol-2
 * workers (including execution roots) after the host sends `host_exec_reply { state: "enabled", hostExec: 1, capToken }`.
 *
 * Plan 080G adds the parent half of `remoteChild: 1` to the same authenticated bridge: `place` asks the
 * host where an authorized child runs, `child` hands it an exact grant, and `reconcile` reads back a
 * child whose reply was lost. They stay off until the host's `enabled` reply names `remoteChild`.
 *
 * Cross-file callers: `rpc-mode.ts`, `task/managed/roots.ts`, `task/managed/dispatch.ts`,
 * `task/managed/host-exec-runner.ts`, `task/managed/remote-child.ts`, `thread/executor-routing.ts`,
 * `thread/services/executor.ts`.
 */
import { Snowflake } from "@oh-my-pi/pi-utils";
import { type HostRequestHandlers, registerHostRequest } from "./host-request";
import {
	isRemoteChildAdmission,
	isRemoteChildOutcome,
	REMOTE_CHILD_VERSION,
	type RemoteChildAdmission,
	type RemoteChildImage,
	type RemoteChildOutcome,
} from "./remote-child";

/** Timeout for host-side live Antigravity inventory pull. */
export const HOST_EXEC_INVENTORY_TIMEOUT_MS = 25_000;
/** Timeout for host-side pre-spend target preparation. */
export const HOST_EXEC_PREPARE_TIMEOUT_MS = 15_000;
/** Timeout for the host's placement decision. It starts no work. */
export const HOST_EXEC_PLACE_TIMEOUT_MS = 30_000;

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

/** Facts of one authorized child the host needs to choose a Mac. No prompt, account or pool. */
export interface RpcHostExecPlaceParams {
	requestKey: string;
	root: string;
	call: string;
	item: string;
	attempt: number;
	agent: string;
	harness: "omp" | "antigravity";
	route: string;
	level?: string;
	/** The parent's checkout; the host maps it to a repository identity. */
	cwd: string;
	base: string;
	subdir: string;
	readOnly: boolean;
	images: boolean;
}

/** One exact grant with the payload and images it binds. */
export interface RpcHostExecChildParams {
	requestKey: string;
	grant: string;
	digest: string;
	payload: string;
	attachments: RemoteChildImage[];
}

export type RpcHostExecRequest =
	| ({ type: "host_exec_request"; id: string; op: "place"; capToken: string } & RpcHostExecPlaceParams)
	| ({ type: "host_exec_request"; id: string; op: "child"; capToken: string } & RpcHostExecChildParams)
	| { type: "host_exec_request"; id: string; op: "reconcile"; capToken: string; requestKey: string; digest: string }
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
	/** The host can place children on another Mac. Absent on every older host. */
	remoteChild?: 1;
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
	preSpendUnavailable?: boolean;
	unavailableReason?: string;
};

/** Where the host put an authorized child. `refused` stops the batch before any spend. */
export type RpcHostExecPlacedReply = { type: "host_exec_reply"; id: string; state: "placed" } & (
	| { placement: "local" }
	| { placement: "remote"; host: string; repository: string }
	| { placement: "refused"; error: string }
);

/** The target proved its own offer (`admitted`) or its child's first request may be out (`started`). */
export type RpcHostExecChildEventReply = { type: "host_exec_reply"; id: string; digest: string } & (
	| { state: "child_admitted"; admission: RemoteChildAdmission }
	| { state: "child_started"; sessionId: string }
);

export type RpcHostExecChildEndReply = {
	type: "host_exec_reply";
	id: string;
	state: "child_ended";
	digest: string;
	outcome: RemoteChildOutcome;
};

export type RpcHostExecReply =
	| RpcHostExecPlacedReply
	| RpcHostExecChildEventReply
	| RpcHostExecChildEndReply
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
	/** Present only on the main thread of a session whose host negotiated `remoteChild`. */
	readonly remote?: RemoteChildClient;
	inventory(signal?: AbortSignal): Promise<RpcHostExecOfferedReply>;
	prepare(params: RpcHostExecPrepareParams, signal?: AbortSignal): Promise<RpcHostExecPreparedReply>;
	run(
		params: RpcHostExecRunParams,
		callbacks?: HostExecRunCallbacks,
		signal?: AbortSignal,
	): Promise<RpcHostExecTerminalReply>;
	cancel(targetId: string, requestKey?: string): void;
}

/** The parent half of `remoteChild: 1`. */
export interface RemoteChildClient {
	place(params: RpcHostExecPlaceParams, signal?: AbortSignal): Promise<RpcHostExecPlacedReply>;
	/**
	 * Hand over one grant. Takes no abort signal: a cancelled caller sends `cancel` and still waits
	 * for the end the target proves, so a stop is never mistaken for a child that never ran.
	 */
	child(
		params: RpcHostExecChildParams,
		onEvent: (frame: RpcHostExecChildEventReply) => void,
	): Promise<RemoteChildOutcome>;
	/**
	 * Read back a grant sent earlier; starts nothing. The host answers once that child ended, or
	 * `unconfirmed` when it cannot tell.
	 */
	reconcile(requestKey: string, digest: string): Promise<RemoteChildOutcome>;
}

type HostExecOp = "inventory" | "prepare" | "run" | "place" | "child" | "reconcile";

/** The one terminal state that answers each request. */
const REPLY_STATE: Readonly<Record<HostExecOp, RpcHostExecReply["state"]>> = {
	inventory: "offered",
	prepare: "prepared",
	run: "terminal",
	place: "placed",
	child: "child_ended",
	reconcile: "child_ended",
};

type PendingHostExecRequest = HostRequestHandlers<RpcHostExecReply> & {
	op: HostExecOp;
	/** Grant digest every frame of a remote child must name. */
	digest?: string;
	onChildEvent?: (frame: RpcHostExecChildEventReply) => void;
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
			frame.state === "terminal" ||
			frame.state === "placed" ||
			frame.state === "child_admitted" ||
			frame.state === "child_started" ||
			frame.state === "child_ended")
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
	#remote: RemoteChildClient | undefined;
	readonly #onRemoteEnabled: (() => void) | undefined;

	constructor(
		output: (frame: RpcHostExecRequest) => void,
		options?: { initiallyEnabled?: boolean; capToken?: string; onRemoteEnabled?: () => void },
	) {
		this.#onRemoteEnabled = options?.onRemoteEnabled;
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

	get remote(): RemoteChildClient | undefined {
		return this.isEnabled ? this.#remote : undefined;
	}

	/** Handle an inbound `host_exec_reply` frame from the host. */
	handleReply(frame: RpcHostExecReply): boolean {
		if (frame.state === "enabled") {
			if (
				frame.hostExec === 1 &&
				typeof frame.capToken === "string" &&
				frame.capToken.length > 0 &&
				!this.#closedError
			) {
				// A new host connection never answers the old one's requests: its remote children are read back instead.
				if (this.#capToken !== undefined && this.#capToken !== frame.capToken) this.#dropRemoteRequests();
				this.#enabled = true;
				this.#capToken = frame.capToken;
				// Each host connection negotiates again: a host that no longer names it withdraws it.
				this.#remote = frame.remoteChild === REMOTE_CHILD_VERSION ? this.#remoteClient() : undefined;
				if (this.#remote) this.#onRemoteEnabled?.();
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
		if (frame.state === "child_admitted" || frame.state === "child_started") {
			// Another grant's event proves nothing about this one.
			if (pending.op === "child" && frame.digest === pending.digest) {
				if (frame.state === "child_admitted" ? isRemoteChildAdmission(frame.admission) : Boolean(frame.sessionId))
					pending.onChildEvent?.(frame);
			}
			return true;
		}
		if (frame.state === "child_ended" && (frame.digest !== pending.digest || !isRemoteChildOutcome(frame.outcome))) {
			pending.clearTimer();
			pending.reject(new Error("The host returned the end of a different or malformed remote child."));
			return true;
		}
		const expectedState = REPLY_STATE[pending.op];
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

	#dropRemoteRequests(): void {
		for (const [id, entry] of this.#pending) {
			if (entry.op !== "child" && entry.op !== "reconcile") continue;
			this.#pending.delete(id);
			entry.reject(new Error("The host reconnected before this remote child ended."));
		}
	}

	#remoteClient(): RemoteChildClient {
		const capToken = (): string => {
			if (!this.isEnabled || !this.#capToken)
				throw this.#closedError ?? new Error("Host execution capability token is unavailable.");
			return this.#capToken;
		};
		return {
			place: async (params, signal) => {
				const token = capToken();
				return (await this.#dispatch(
					"place",
					HOST_EXEC_PLACE_TIMEOUT_MS,
					params.requestKey,
					undefined,
					id => ({ type: "host_exec_request", id, op: "place", capToken: token, ...params }),
					signal,
				)) as RpcHostExecPlacedReply;
			},
			child: async (params, onChildEvent) => {
				const token = capToken();
				const reply = (await this.#dispatch(
					"child",
					undefined,
					params.requestKey,
					undefined,
					id => ({ type: "host_exec_request", id, op: "child", capToken: token, ...params }),
					undefined,
					{ digest: params.digest, onChildEvent },
				)) as RpcHostExecChildEndReply;
				return reply.outcome;
			},
			reconcile: async (requestKey, digest) => {
				const token = capToken();
				const reply = (await this.#dispatch(
					"reconcile",
					undefined,
					undefined,
					undefined,
					id => ({ type: "host_exec_request", id, op: "reconcile", capToken: token, requestKey, digest }),
					undefined,
					{ digest },
				)) as RpcHostExecChildEndReply;
				return reply.outcome;
			},
		};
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
		op: HostExecOp,
		timeoutMs: number | undefined,
		requestKey: string | undefined,
		onStarted: ((frame: RpcHostExecStartedReply) => void) | undefined,
		buildFrame: (id: string) => RpcHostExecRequest,
		signal: AbortSignal | undefined,
		remote?: Pick<PendingHostExecRequest, "digest" | "onChildEvent">,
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
					...remote,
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
