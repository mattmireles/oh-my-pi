/**
 * The worktree-scoped consumption ledger of managed phase commits (Plan 079 Phase 4 §3).
 *
 * A root's session journal only knows its own intents and commits. Two roots (two sessions, two
 * processes) opened over the same verified phase would each see the phase unconsumed. The ledger is the
 * one durable record all of them read: a JSON file in the worktree's git dir holding, per phase
 * (`path`, `phase`, assignment `digest`), the commit that consumed it and the intent of a commit in
 * flight. It is read and written only under the worktree commit lock (`./worktree-lock.ts`), so a
 * read-modify-write never interleaves; each write replaces the file atomically (temp file, fsync,
 * rename). A ledger that cannot be read refuses the commit instead of guessing.
 *
 * Callers: `./commit-gate.ts`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ConsumptionIntent } from "./journal";
import { ManagedRoutingError } from "./policy";
import type { ManagedPhaseBinding } from "./types";

/** The ledger file's name inside the worktree's git dir. */
const LEDGER_FILE = "omp-managed-phase.json";

/** The ledger file's schema version. */
const LEDGER_VERSION = 1;

export interface WorktreeLedger {
	/** Phase key to the SHA of the commit that consumed it. */
	consumed: Record<string, string>;
	/** Phase key to the intent of a commit whose outcome is not yet recorded. */
	pending: Record<string, ConsumptionIntent>;
}

/** The ledger key of a phase: worktree-independent, because the ledger already lives in one worktree's git dir. */
export function ledgerKey(binding: Pick<ManagedPhaseBinding, "path" | "phase" | "digest">): string {
	return `${binding.path}\0${binding.phase}\0${binding.digest}`;
}

/** Read the ledger of the worktree whose git dir is `gitDir`; a missing file is an empty ledger. */
export function readLedger(gitDir: string): WorktreeLedger {
	const file = path.join(gitDir, LEDGER_FILE);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { consumed: {}, pending: {} };
		throw new ManagedRoutingError(`The managed phase ledger ${file} cannot be read; no phase commit is made.`, {
			cause: error,
		});
	}
	try {
		const body = JSON.parse(text) as { version?: unknown; consumed?: unknown; pending?: unknown };
		if (
			body.version !== LEDGER_VERSION ||
			typeof body.consumed !== "object" ||
			body.consumed === null ||
			typeof body.pending !== "object" ||
			body.pending === null
		) {
			throw new Error("unexpected shape");
		}
		return {
			consumed: { ...(body.consumed as Record<string, string>) },
			pending: { ...(body.pending as Record<string, ConsumptionIntent>) },
		};
	} catch (error) {
		throw new ManagedRoutingError(
			`The managed phase ledger ${file} is not valid; no phase commit is made until the owner inspects it.`,
			{ cause: error },
		);
	}
}

/** Replace the ledger atomically and durably (temp file, fsync, rename, fsync of the dir). */
export function writeLedger(gitDir: string, ledger: WorktreeLedger): void {
	const file = path.join(gitDir, LEDGER_FILE);
	const temp = `${file}.${process.pid}.tmp`;
	const fd = fs.openSync(temp, "w", 0o600);
	try {
		fs.writeSync(fd, `${JSON.stringify({ version: LEDGER_VERSION, ...ledger })}\n`);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(temp, file);
	const dir = fs.openSync(gitDir, "r");
	try {
		fs.fsyncSync(dir);
	} finally {
		fs.closeSync(dir);
	}
}
