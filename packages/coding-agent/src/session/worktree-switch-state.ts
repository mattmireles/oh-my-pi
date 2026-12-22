/**
 * The single pending `switch_worktree` relocation of one root session. The tool
 * validates and prepares the target, then stores it here; `AgentSession` consumes
 * it at the exclusive post-tool boundary before the next model request. Keyed by
 * the session manager so a `/new` or a different session can never inherit it.
 */
import type { SessionManager } from "./session-manager";

export interface PendingWorktreeSwitch {
	/** Absolute path of the checkout to move the session to. */
	target: string;
	/** Branch created or checked out, when known. */
	branch?: string;
	/** True when this switch created the checkout; a rollback never removes it. */
	created: boolean;
	/** The cwd the request was validated against. */
	sourceCwd: string;
}

// The tool holds the session manager as a read-only view; the session itself holds the concrete
// manager. Keying by object identity keeps both views on the same pending switch.
const pending = new WeakMap<object, PendingWorktreeSwitch>();

export function pendingWorktreeSwitch(sessionManager: SessionManager | object): PendingWorktreeSwitch | undefined {
	return pending.get(sessionManager);
}

export function setPendingWorktreeSwitch(sessionManager: SessionManager | object, value: PendingWorktreeSwitch): void {
	pending.set(sessionManager, value);
}

export function takePendingWorktreeSwitch(sessionManager: SessionManager | object): PendingWorktreeSwitch | undefined {
	const value = pending.get(sessionManager);
	if (value) pending.delete(sessionManager);
	return value;
}

export function clearPendingWorktreeSwitch(sessionManager: SessionManager | object): void {
	pending.delete(sessionManager);
}
