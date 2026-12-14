/**
 * The worktree-scoped exclusive lock of a managed phase commit (Plan 079 Phase 4 §3).
 *
 * Consuming a phase is read-reconcile, open intent, write Git, close intent: two callers (two tool
 * calls, two roots, two processes) interleaving those steps on one worktree could close each other's
 * live intent. One OS-backed lock on a file in the worktree's own git dir serializes them. The kernel
 * owns the lock, so a holder that dies releases it at once: only a dead owner's lock is ever stale, and
 * nothing is stolen from a live one. A contender waits a bounded time, then refuses.
 */
import { acquireFileLock, type FileLockHandle } from "@oh-my-pi/pi-utils/file-lock";
import * as path from "node:path";
import { ManagedRoutingError } from "./policy";

/** Bounds of the wait for the lock; mutable so tests can shorten them. */
export const managedCommitLimits = { lockRetries: 100, lockRetryDelayMs: 100 };

/** The lock file's stem; `acquireFileLock` appends `.lock`. */
const LOCK_STEM = "omp-managed-phase";

/**
 * Take the exclusive commit lock of the worktree whose git dir is `gitDir`. Resolves with the lock
 * handle (release it in a `finally`), or throws a {@link ManagedRoutingError} when another commit
 * still holds it after the bounded wait.
 */
export async function acquireWorktreeCommitLock(gitDir: string, signal?: AbortSignal): Promise<FileLockHandle> {
	const { lockRetries, lockRetryDelayMs } = managedCommitLimits;
	try {
		return await acquireFileLock(path.join(gitDir, LOCK_STEM), {
			retries: lockRetries,
			retryDelayMs: lockRetryDelayMs,
			signal,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		throw new ManagedRoutingError(
			`Another managed phase commit holds this worktree's commit lock (waited ${Math.round((lockRetries * lockRetryDelayMs) / 1000)}s). Wait for it to finish and call again; its phase is never touched by this call.`,
			{ cause: error },
		);
	}
}
