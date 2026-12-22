/**
 * Shared session relocation with rollback, used by `/move`, `/wt` and the managed
 * `switch_worktree` tool. The session manager's cwd, the process/shard project dir
 * (`setProjectDir`, which is shard-local in `@oh-my-pi/pi-utils`) and the
 * project-scoped capabilities all move together; any failure rolls the journal and
 * workspace back to the source. A failed rollback is reported with the actual cwd
 * so the caller can pause visibly instead of guessing.
 */
import { errorMessage, setProjectDir } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { AgentSession } from "./agent-session";
import { type CwdRescopeOptions, rescopeSessionToCwd } from "./cwd-rescope";
import type { SessionManager } from "./session-manager";

export interface RelocateSessionRuntime {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	refreshCommands?: () => Promise<void> | void;
	notifyConfigChanged?: () => Promise<void> | void;
	notifyTitleChanged?: () => Promise<void> | void;
}

export type RelocateSessionResult =
	| { ok: true; cwd: string; memoryWarning?: string }
	| {
			ok: false;
			message: string;
			rollbackFailed?: boolean;
			actualCwd?: string;
	  };

/** Re-scope process/shard cwd and the session's project-scoped capabilities to `cwd`. */
async function rescopeToCwd(
	runtime: Pick<RelocateSessionRuntime, "session" | "settings" | "refreshCommands">,
	cwd: string,
	options?: CwdRescopeOptions,
): Promise<string | undefined> {
	setProjectDir(cwd);
	const memoryWarning = await rescopeSessionToCwd(runtime.session, runtime.settings, cwd, options);
	await runtime.refreshCommands?.();
	return memoryWarning;
}

async function failedRollback(
	runtime: RelocateSessionRuntime,
	rollbackError: unknown,
): Promise<RelocateSessionResult> {
	const actual = runtime.sessionManager.getCwd();
	try {
		await rescopeToCwd(runtime, actual, { restore: true });
	} catch {
		return {
			ok: false,
			rollbackFailed: true,
			actualCwd: actual,
			message: `Move failed and rollback failed: ${errorMessage(rollbackError)} (failed to re-align workspace to ${actual}; process remains at source while session is at ${actual})`,
		};
	}
	return {
		ok: false,
		rollbackFailed: true,
		actualCwd: actual,
		message: `Move failed and rollback failed: ${errorMessage(rollbackError)} (workspace remains at ${actual})`,
	};
}

/**
 * Relocate `runtime.session` to the existing directory `resolvedPath`, rolling back on
 * failure. Returns the outcome; callers own output wording and any disposal policy.
 */
export async function relocateSession(
	runtime: RelocateSessionRuntime,
	resolvedPath: string,
): Promise<RelocateSessionResult> {
	try {
		await runtime.settings.flush();
	} catch (err) {
		return { ok: false, message: `Failed to save pending settings: ${errorMessage(err)}` };
	}
	const previousState = runtime.sessionManager.captureState();
	try {
		await runtime.session.moveSession(resolvedPath);
	} catch (err) {
		return { ok: false, message: `Move failed: ${errorMessage(err)}` };
	}
	try {
		setProjectDir(resolvedPath);
	} catch (err) {
		try {
			await runtime.sessionManager.rollbackMove(previousState);
		} catch (rollbackError) {
			return failedRollback(runtime, rollbackError);
		}
		return { ok: false, message: `Move failed: ${errorMessage(err)}` };
	}
	let memoryWarning: string | undefined;
	try {
		memoryWarning = await rescopeToCwd(runtime, resolvedPath);
	} catch (err) {
		try {
			await runtime.sessionManager.rollbackMove(previousState);
			memoryWarning = await rescopeToCwd(runtime, previousState.cwd, { restore: true });
		} catch (rollbackError) {
			return failedRollback(runtime, rollbackError);
		}
		return { ok: false, message: `Move failed: ${errorMessage(err)}` };
	}
	await runtime.notifyConfigChanged?.();
	await runtime.notifyTitleChanged?.();
	return { ok: true, cwd: runtime.sessionManager.getCwd(), ...(memoryWarning ? { memoryWarning } : {}) };
}
