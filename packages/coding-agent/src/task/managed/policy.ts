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
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { POLICY_PROTOCOL_VERSION } from "./types";

/** A managed call the engine refuses: blocked policy, policy refusal or a violated authorization. */
export class ManagedRoutingError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ManagedRoutingError";
	}
}

/** The policy did not answer in time; the operation may still have committed on its side. */
export class PolicyTimeoutError extends ManagedRoutingError {
	constructor(message: string) {
		super(message);
		this.name = "PolicyTimeoutError";
	}
}

/** Bounds of one policy operation. Mutable so tests can shorten the 20 s contract timeout. */
export const managedPolicyLimits = { timeoutMs: 20_000, maxOutputBytes: 1 << 20 };

/** The only environment variables a policy process inherits: enough to find `$HOME` and run. */
const POLICY_ENV_KEYS = ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME"] as const;

function policyEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of POLICY_ENV_KEYS) {
		const value = Bun.env[key];
		if (value !== undefined) env[key] = value;
	}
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
	if (problem) throw new ManagedRoutingError(`Managed routing is blocked: ${problem}.`);
	signal?.throwIfAborted();
	const input = JSON.stringify({ protocol: POLICY_PROTOCOL_VERSION, ...payload });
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
			);
		}
		if (text.length > managedPolicyLimits.maxOutputBytes) {
			throw new ManagedRoutingError("Managed routing is blocked: the routing policy answer is too large.");
		}
		let answer: unknown;
		try {
			answer = JSON.parse(text);
		} catch {
			throw new ManagedRoutingError("Managed routing is blocked: the routing policy answer is not JSON.");
		}
		if (!isRecord(answer)) {
			throw new ManagedRoutingError("Managed routing is blocked: the routing policy answer is not a JSON object.");
		}
		if (answer.protocol !== undefined && answer.protocol !== POLICY_PROTOCOL_VERSION) {
			throw new ManagedRoutingError(
				`Managed routing is blocked: the routing policy speaks protocol ${JSON.stringify(answer.protocol)}, not ${POLICY_PROTOCOL_VERSION}.`,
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
