/**
 * Client of the host routing policy (`borg model policy`): one process per
 * operation, argv exactly as the trusted launch option gave it, JSON on stdin,
 * JSON on stdout. Exit 0 with a JSON object is an answer (which may be a
 * refusal); anything else — a relative or missing executable, a non-zero exit, a
 * timeout, unparsable output — blocks the call. Never a fallback to unmanaged.
 *
 * The child gets a minimal environment (no provider keys or tokens) and only
 * routing metadata on stdin: never prompts, tool payloads or file contents.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { currentShardSession, isRecord, logger } from "@oh-my-pi/pi-utils";
import { routingProtocol } from "./policy-argv";

/** A managed call the engine refuses: blocked policy, policy refusal or a violated authorization. */
export class ManagedRoutingError extends Error {
	/** Fixed diagnostic class; safe to show a host where the message is not. */
	readonly category: ManagedRefusalCategory;

	constructor(message: string, options?: ErrorOptions & { category?: ManagedRefusalCategory }) {
		super(message, options);
		this.name = "ManagedRoutingError";
		this.category = options?.category ?? "refused";
	}
}

/** Why a managed batch was refused, without the policy's, provider's or filesystem's own words. */
export type ManagedRefusalCategory =
	| "policy-refused"
	| "no-eligible-route"
	| "policy-unavailable"
	| "policy-answer-invalid"
	| "blocked"
	| "refused";

/**
 * Whether `error` is a managed routing refusal, also after it crossed a worker link (which keeps the
 * error's name, not its class).
 */
export function isManagedRoutingError(error: unknown): boolean {
	return (
		error instanceof ManagedRoutingError ||
		(error instanceof Error && /^(ManagedRouting|PolicyTimeout|PolicyProtocol)Error$/.test(error.name))
	);
}

/** The policy did not answer in time; the operation may still have committed on its side. */
export class PolicyTimeoutError extends ManagedRoutingError {
	constructor(message: string) {
		super(message, { category: "policy-unavailable" });
		this.name = "PolicyTimeoutError";
	}
}

/** The policy answered, but in another protocol; `answer` may still name holds it reserved. */
export class PolicyProtocolError extends ManagedRoutingError {
	readonly answer: Record<string, unknown>;
	constructor(message: string, answer: Record<string, unknown>) {
		super(message, { category: "policy-answer-invalid" });
		this.name = "PolicyProtocolError";
		this.answer = answer;
	}
}

/**
 * Bounds of one policy operation and the `live` renewal period of a running child's holds (inside the
 * policy's two-refresh orphan window). Mutable so tests can shorten them.
 */
export const managedPolicyLimits = { timeoutMs: 20_000, maxOutputBytes: 1 << 20, liveRenewalMs: 4 * 60_000 };

/** The only environment variables a policy process inherits: enough to find `$HOME` and run. */
const POLICY_ENV_KEYS = ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME"] as const;

/**
 * The delegated plan scope a host launched this session with (`borg delegate-plan`, Plan 080G). Every
 * policy operation carries all of it: the policy verifies the claim against the server and refuses a
 * partial or forged one, so dropping a variable here would silently lift the scope.
 */
const DELEGATION_ENV = {
	id: "BORG_DELEGATION_ID",
	digest: "BORG_DELEGATION_DIGEST",
	host: "BORG_DELEGATION_HOST",
	reviewMode: "BORG_DELEGATION_REVIEW_MODE",
} as const;

/** Delegation scope read back in `ready` and `get_state`. */
export type SessionDelegation = Partial<Record<keyof typeof DELEGATION_ENV, string>>;

/** The calling session's delegation scope: its own shard environment, else the process's; undefined when none. */
export function sessionDelegation(): SessionDelegation | undefined {
	const own = currentShardSession()?.env;
	const scope: SessionDelegation = {};
	let present = false;
	for (const [field, key] of Object.entries(DELEGATION_ENV) as [keyof SessionDelegation, string][]) {
		const value = own?.[key] ?? Bun.env[key];
		if (value === undefined) continue;
		scope[field] = value;
		present = true;
	}
	return present ? scope : undefined;
}

function policyEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of POLICY_ENV_KEYS) {
		const value = Bun.env[key];
		if (value !== undefined) env[key] = value;
	}
	const delegation = sessionDelegation();
	if (delegation)
		for (const [field, value] of Object.entries(delegation))
			env[DELEGATION_ENV[field as keyof typeof DELEGATION_ENV]] = value;
	return env;
}

/** Why `argv` cannot run as a policy command, or undefined when its executable is an absolute runnable file. */
export async function policyExecutableProblem(argv: readonly string[]): Promise<string | undefined> {
	const executable = argv[0];
	if (executable === undefined) return "the routing policy command is empty";
	if (!path.isAbsolute(executable)) {
		return `the routing policy executable ${JSON.stringify(executable)} is not an absolute path`;
	}
	try {
		await fs.access(executable, fs.constants.X_OK);
	} catch {
		return `the routing policy executable ${executable} is missing or not executable`;
	}
	return undefined;
}

/**
 * Run one policy operation. Resolves with the policy's JSON object; throws
 * {@link ManagedRoutingError} (or {@link PolicyTimeoutError}) when the call must
 * be blocked.
 */
export async function runPolicyOperation(
	argv: readonly string[],
	payload: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const problem = await policyExecutableProblem(argv);
	if (problem) throw new ManagedRoutingError(`Managed routing is blocked: ${problem}.`, { category: "policy-unavailable" });
	signal?.throwIfAborted();
	const protocol = routingProtocol(argv);
	const input = JSON.stringify({ ...payload, protocol });
	let child: Bun.Subprocess<Uint8Array, "pipe", "pipe">;
	try {
		child = Bun.spawn([...argv], {
			stdin: Buffer.from(input),
			stdout: "pipe",
			stderr: "pipe",
			env: policyEnv(),
		});
	} catch (error) {
		throw new ManagedRoutingError(
			`Managed routing is blocked: the routing policy could not start (${error instanceof Error ? error.message : String(error)}).`,
			{ category: "policy-unavailable" },
		);
	}
	const { promise: timedOut, resolve: onTimeout } = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => onTimeout("timeout"), managedPolicyLimits.timeoutMs);
	const onAbort = () => child.kill();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const stdout = new Response(child.stdout).text();
		const stderr = new Response(child.stderr).text();
		const outcome = await Promise.race([child.exited, timedOut]);
		if (outcome === "timeout") {
			child.kill();
			throw new PolicyTimeoutError(
				`Managed routing is blocked: the routing policy did not answer ${String(payload.op)} within ${managedPolicyLimits.timeoutMs} ms.`,
			);
		}
		signal?.throwIfAborted();
		const text = await stdout;
		if (outcome !== 0) {
			const detail = (await stderr).trim().split("\n").slice(-3).join(" ").slice(0, 400);
			throw new ManagedRoutingError(
				`Managed routing is blocked: the routing policy exited with status ${outcome}${detail ? ` (${detail})` : ""}.`,
				{ category: "policy-unavailable" },
			);
		}
		if (text.length > managedPolicyLimits.maxOutputBytes) {
			throw new ManagedRoutingError("Managed routing is blocked: the routing policy answer is too large.", { category: "policy-answer-invalid" });
		}
		let answer: unknown;
		try {
			answer = JSON.parse(text);
		} catch {
			throw new ManagedRoutingError("Managed routing is blocked: the routing policy answer is not JSON.", { category: "policy-answer-invalid" });
		}
		if (!isRecord(answer)) {
			throw new ManagedRoutingError("Managed routing is blocked: the routing policy answer is not a JSON object.", { category: "policy-answer-invalid" });
		}
		// Every answer echoes the protocol (B4): a policy that does not is another version, never trusted.
		if (answer.protocol !== protocol) {
			throw new PolicyProtocolError(
				answer.protocol === undefined
					? `Managed routing is blocked: the routing policy answer does not echo protocol ${protocol}; update Borg.`
					: `Managed routing is blocked: the routing policy speaks protocol ${JSON.stringify(answer.protocol)}, not ${protocol}.`,
				answer,
			);
		}
		return answer;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Run an operation the policy keys idempotently (dispatch by root/call/item/attempt, settle by
 * hold). A timeout is ambiguous — the policy may have committed — so the identical operation is
 * retried once to reconcile; its answer is the one stored decision, never a second reservation.
 */
export async function runReconciledPolicyOperation(
	argv: readonly string[],
	payload: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	try {
		return await runPolicyOperation(argv, payload, signal);
	} catch (error) {
		if (!(error instanceof PolicyTimeoutError)) throw error;
		logger.warn("Routing policy timed out; retrying the identical operation to reconcile", { op: payload.op });
		return await runPolicyOperation(argv, payload, signal);
	}
}
