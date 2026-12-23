/**
 * What a window of a session's turns changed on disk, from its change journal, and putting it back.
 * Serves Borg's "Files changed" card, its diff, Undo and "rewind conversation and code" through the
 * `get_file_changes` and `revert_file_changes` RPCs.
 *
 * A path can be put back only when the journal proves the agents' writes are the only changes to it
 * across the window: every selected write starts from exactly what the previous one left (no `gap`,
 * no unreplayable record, no fresh `base` that differs), the content to restore decoded without loss,
 * and the file on disk is still, byte for byte, what the last selected write left. Anything else is
 * listed with its reason and never written: the folder is shared with other agents and the owner.
 *
 * Files a command named and a program changed (`observed` records, see `journal.ts`) are listed too,
 * always without Undo, unless the chain already holds the same write.
 */
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import {
	type ChangeJournal,
	type ChangeRecord,
	type JournalRecord,
	lineChangeCounts,
	type ObservedRecord,
	type ShellGapRecord,
} from "./journal";

export interface FileChangeWindow {
	/** First write to include, epoch ms (inclusive). */
	sinceMs: number;
	/** First write to leave out, epoch ms (exclusive); open-ended when absent. */
	untilMs?: number;
	/** Only this agent's writes (`Main`, a subagent's registry id); every agent's when absent. */
	agent?: string;
	/** Exact external turn ID to match for records carrying `turnId` (never timestamp-matched). */
	turnId?: string;
	/** Exact external turn IDs to match for records carrying `turnId` (never timestamp-matched). */
	turnIds?: string[];
	/** Checkout root; records carrying `checkout` must match exactly, and symlink checks stop here. */
	checkout?: string;
}

/** Honest summary of an external shell command whose writes or deletions cannot be undone. */
export interface ShellGapSummary {
	callId: string;
	tool: string;
	at: number;
	reason: string;
	summary?: string;
}

export interface FileChange {
	path: string;
	status: "created" | "modified" | "deleted";
	added: number;
	removed: number;
	/** Undo can put the file back (subject to the disk check at the time of the write). */
	undoable: boolean;
	/** Why Undo cannot put it back, in the owner's words. */
	reason?: string;
	firstAt: number;
	lastAt: number;
	/** Content before the window and after it (`null`: absent); only with `includeText`. */
	before?: string | null;
	after?: string | null;
}

export interface RevertResult {
	restored: string[];
	skipped: Array<{ path: string; reason: string }>;
	gaps?: ShellGapSummary[];
}

interface PathWindow {
	path: string;
	first: number;
	last: number;
	before: string | null | undefined;
	after: string | null | undefined;
	mode?: number;
	reason?: string;
}

const REPLACEMENT = "�";
const OBSERVED_REASON =
	"It changed while a command that names it ran, and Borg can't tell which program or agent wrote it.";
const SYMLINK_REASON = "Path is a symlink; Borg will not modify or follow symlinks.";
const ESCAPE_REASON = "Path escapes checkout; Borg will not modify or follow it.";
const SHELL_GAP_REASON =
	"A shell command ran during this turn. Shell writes and deletions cannot be undone automatically, and file deletions may be missing from this list.";
const DEFAULT_RESTORE_MODE = 0o644;
const POSIX_PERM_MASK = 0o777;

class SymlinkError extends Error {}

function windowTurnFilter(window: FileChangeWindow): { hasTurnFilter: boolean; turnSet: Set<string> } {
	const turnSet = new Set<string>();
	if (window.turnId !== undefined) turnSet.add(window.turnId);
	if (window.turnIds !== undefined) {
		for (const id of window.turnIds) turnSet.add(id);
	}
	return { hasTurnFilter: window.turnId !== undefined || window.turnIds !== undefined, turnSet };
}

function collectShellGaps(all: readonly JournalRecord[], window: FileChangeWindow): ShellGapSummary[] {
	const { hasTurnFilter, turnSet } = windowTurnFilter(window);
	if (!hasTurnFilter) return [];
	return all
		.filter((record): record is ShellGapRecord => {
			if (record.type !== "shell_gap") return false;
			if (window.agent !== undefined && record.agent !== window.agent) return false;
			if (window.checkout === undefined || record.checkout !== window.checkout) return false;
			return turnSet.has(record.turnId);
		})
		.map(record => ({
			callId: record.callId,
			tool: record.tool,
			at: record.at,
			reason: SHELL_GAP_REASON,
			...(record.summary !== undefined ? { summary: record.summary } : {}),
		}));
}

/** Reject symlinks at `file` and (when `checkout` is supplied) every ancestor inside `checkout`. */
async function assertNoSymlinkPath(file: string, checkout?: string): Promise<void> {
	if (checkout !== undefined) {
		const rawCheckout = path.resolve(checkout);
		const resolvedFile = path.resolve(file);
		let realCheckout = rawCheckout;
		try {
			realCheckout = await fs.realpath(rawCheckout);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		let rel: string | undefined;
		if (resolvedFile === realCheckout || resolvedFile.startsWith(`${realCheckout}${path.sep}`)) {
			rel = path.relative(realCheckout, resolvedFile);
		} else if (resolvedFile === rawCheckout || resolvedFile.startsWith(`${rawCheckout}${path.sep}`)) {
			rel = path.relative(rawCheckout, resolvedFile);
		}
		if (rel === undefined || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
			throw new SymlinkError(ESCAPE_REASON);
		}
		let current = realCheckout;
		for (const segment of rel.split(path.sep)) {
			if (!segment || segment === ".") continue;
			current = path.join(current, segment);
			try {
				const stat = await fs.lstat(current);
				if (stat.isSymbolicLink()) throw new SymlinkError(SYMLINK_REASON);
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
		}
		return;
	}
	try {
		const stat = await fs.lstat(file);
		if (stat.isSymbolicLink()) throw new SymlinkError(SYMLINK_REASON);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

/** Each path's window: the content around it, and why it cannot be undone (if so). */
async function pathWindows(
	journal: ChangeJournal,
	window: FileChangeWindow,
	preloaded?: readonly JournalRecord[],
): Promise<PathWindow[]> {
	const all = preloaded ?? (await journal.read());
	const records = all.filter((record): record is ChangeRecord => record.type === "change");
	const { hasTurnFilter, turnSet } = windowTurnFilter(window);
	const until = window.untilMs ?? Number.POSITIVE_INFINITY;
	const inWindow = (record: { at: number; agent: string; turnId?: string; checkout?: string; source?: string }) => {
		if (window.agent !== undefined && record.agent !== window.agent) return false;
		if (record.checkout !== undefined) {
			if (window.checkout === undefined || record.checkout !== window.checkout) return false;
		}
		if (hasTurnFilter) {
			// Turn-scoped queries match strictly by exact turn membership and checkout, never by timestamp or untagged reverts.
			return (
				record.turnId !== undefined &&
				window.checkout !== undefined &&
				record.checkout === window.checkout &&
				turnSet.has(record.turnId)
			);
		}
		if (record.turnId !== undefined || record.source === "external-acp") return false;
		return record.at >= window.sinceMs && record.at < until;
	};
	const byPath = new Map<string, ChangeRecord[]>();
	for (const record of records) {
		const list = byPath.get(record.path);
		if (list) list.push(record);
		else byPath.set(record.path, [record]);
	}
	const result: PathWindow[] = [];
	for (const [file, chain] of byPath) {
		const inside = chain.map((record, index) => ({ record, index })).filter(({ record }) => inWindow(record));
		if (inside.length === 0) continue;
		const firstIndex = inside[0].index;
		const lastIndex = inside[inside.length - 1].index;
		const writes = await journal.history(chain.slice(0, lastIndex + 1));
		// The window's own writes (with an agent filter, that agent's): a write by someone else between two
		// of them leaves a break in the chain, checked below.
		const selected = inside.map(({ index }) => writes[index]);
		let observedMode: number | undefined;
		for (let i = firstIndex; i >= 0; i--) {
			if (chain[i].mode !== undefined) {
				observedMode = chain[i].mode! & POSIX_PERM_MASK;
				break;
			}
		}
		const entry: PathWindow = {
			path: file,
			first: chain[firstIndex].at,
			last: chain[lastIndex].at,
			before: selected[0]?.before,
			after: selected[selected.length - 1]?.after,
			...(observedMode !== undefined ? { mode: observedMode } : {}),
		};
		if (selected.some(write => write === undefined)) {
			entry.reason = "Its history in this chat can't be replayed (too large, binary or incomplete).";
		} else {
			for (let i = 1; i < selected.length; i++) {
				if (selected[i]?.before !== selected[i - 1]?.after) {
					entry.reason = "Someone else changed it between this chat's edits.";
					break;
				}
			}
		}
		if (!entry.reason && entry.before?.includes(REPLACEMENT)) {
			entry.reason = "It isn't valid UTF-8 text, so its earlier version can't be restored exactly.";
		}
		if (!entry.reason) {
			try {
				await assertNoSymlinkPath(entry.path, window.checkout);
			} catch (error) {
				if (error instanceof SymlinkError) entry.reason = error.message;
				else throw error;
			}
		}
		result.push(entry);
	}
	// An observed change the chain already holds (the shell saw that write and recorded it while the
	// command ran) is listed once, whichever window the command's end fell in.
	const observed = all.filter(
		(record): record is ObservedRecord =>
			record.type === "observed" &&
			inWindow(record) &&
			!byPath.get(record.path)?.some(change => change.at >= record.since && change.sum === record.sum),
	);
	await addObserved(journal, result, observed);
	return result.sort((a, b) => a.first - b.first || a.path.localeCompare(b.path));
}

/**
 * Folds the files a command named and a program changed into `result`: a path of its own, or the
 * chain's path widened to cover them. Either way it can't be undone.
 */
async function addObserved(
	journal: ChangeJournal,
	result: PathWindow[],
	observed: readonly ObservedRecord[],
): Promise<void> {
	const byPath = new Map<string, ObservedRecord[]>();
	for (const record of observed) byPath.set(record.path, [...(byPath.get(record.path) ?? []), record]);
	for (const [file, list] of byPath) {
		const first = list[0];
		const last = list[list.length - 1];
		const before = await journal.observedContent(first.before);
		const after = await journal.observedContent(last.after);
		const entry = result.find(candidate => candidate.path === file);
		if (!entry) {
			result.push({ path: file, first: first.at, last: last.at, before, after, reason: OBSERVED_REASON });
			continue;
		}
		entry.reason ??= OBSERVED_REASON;
		if (first.at < entry.first) {
			entry.first = first.at;
			entry.before = before;
		}
		if (last.at > entry.last) {
			entry.last = last.at;
			entry.after = after;
		}
	}
}

/** External shell command gaps matching the window's exact turn IDs and checkout. */
export async function shellGaps(journal: ChangeJournal, window: FileChangeWindow): Promise<ShellGapSummary[]> {
	return collectShellGaps(await journal.read(), window);
}

/** The files the window's writes changed, oldest first, plus any matching external shell gaps. */
export async function fileChangesWithGaps(
	journal: ChangeJournal,
	window: FileChangeWindow & { path?: string; includeText?: boolean },
): Promise<{ changes: FileChange[]; gaps: ShellGapSummary[] }> {
	const all = await journal.read();
	const windows = await pathWindows(journal, window, all);
	const changes = windows
		.filter(entry => window.path === undefined || entry.path === window.path)
		.map(entry => {
			const before = entry.before ?? null;
			const after = entry.after ?? null;
			const counts =
				entry.before === undefined || entry.after === undefined
					? { added: 0, removed: 0 }
					: lineChangeCounts(before, after);
			const change: FileChange = {
				path: entry.path,
				status: entry.before === null ? "created" : entry.after === null ? "deleted" : "modified",
				...counts,
				undoable: entry.reason === undefined,
				firstAt: entry.first,
				lastAt: entry.last,
			};
			if (entry.reason) change.reason = entry.reason;
			if (window.includeText) {
				change.before = entry.before ?? null;
				change.after = entry.after ?? null;
			}
			return change;
		});
	return { changes, gaps: collectShellGaps(all, window) };
}

/** The files the window's writes changed, oldest first. */
export async function fileChanges(
	journal: ChangeJournal,
	window: FileChangeWindow & { path?: string; includeText?: boolean },
): Promise<FileChange[]> {
	return (await fileChangesWithGaps(journal, window)).changes;
}

/** The file's bytes, or `null` when it does not exist. Refuses symlinks with {@link SymlinkError}. */
async function readDisk(file: string, checkout?: string): Promise<Buffer | null> {
	await assertNoSymlinkPath(file, checkout);
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
		const stat = await handle.stat();
		if (!stat.isFile()) throw new SymlinkError(SYMLINK_REASON);
		return await handle.readFile();
	} catch (error) {
		if (isEnoent(error)) return null;
		if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new SymlinkError(SYMLINK_REASON);
		throw error;
	} finally {
		await handle?.close();
	}
}

function matches(disk: Buffer | null, text: string | null): boolean {
	if (text === null) return disk === null;
	return disk !== null && disk.equals(Buffer.from(text, "utf8"));
}

/** Test hook: runs between the last disk check and the write (a peer saving in that instant). */
export const revertHooks: { beforeWrite?: (file: string) => Promise<void> } = {};

/**
 * Put back every undoable file of the window: compare, write a temp file beside it, compare again,
 * then rename (or unlink a file the window created; a deleted file comes back with a no-clobber
 * link). Each put-back is journaled as a `revert` write, so later undos compose. `dryRun` checks
 * without writing.
 */
export async function revertFileChanges(
	journal: ChangeJournal,
	window: FileChangeWindow & { dryRun?: boolean },
): Promise<RevertResult> {
	const all = await journal.read();
	const result: RevertResult = { restored: [], skipped: [] };
	for (const entry of await pathWindows(journal, window, all)) {
		if (entry.reason || entry.before === undefined || entry.after === undefined) {
			result.skipped.push({ path: entry.path, reason: entry.reason ?? "Its history can't be replayed." });
			continue;
		}
		const before = entry.before;
		const after = entry.after;
		try {
			if (!matches(await readDisk(entry.path, window.checkout), after)) {
				result.skipped.push({ path: entry.path, reason: "It changed after this chat's last edit." });
				continue;
			}
			if (window.dryRun) {
				result.restored.push(entry.path);
				continue;
			}
			if (await putBack(entry.path, before, after, entry.mode, window.checkout)) {
				const { hasTurnFilter } = windowTurnFilter(window);
				journal.recordChange({
					agent: window.agent ?? "Main",
					tool: "revert",
					path: entry.path,
					before: after,
					after: before,
					...(entry.mode !== undefined ? { mode: entry.mode } : {}),
					...(window.checkout !== undefined ? { checkout: window.checkout } : {}),
					...(hasTurnFilter ? { source: "external-acp" as const } : {}),
				});
				result.restored.push(entry.path);
			} else {
				result.skipped.push({ path: entry.path, reason: "It changed while Borg was putting it back." });
			}
		} catch (error) {
			if (error instanceof SymlinkError) {
				result.skipped.push({ path: entry.path, reason: error.message });
			} else {
				result.skipped.push({ path: entry.path, reason: `Couldn't write it: ${String(error)}` });
			}
		}
	}
	const gaps = collectShellGaps(all, window);
	if (gaps.length > 0) {
		result.gaps = gaps;
		for (const gap of gaps) {
			result.skipped.push({
				path: `(shell: ${gap.tool})`,
				reason: gap.summary ? `${gap.reason} Command: ${gap.summary}` : gap.reason,
			});
		}
	}
	await journal.flush();
	return result;
}

/** Writes `before` over a file that still holds `after`. False when it changed in the meantime. */
async function putBack(
	file: string,
	before: string | null,
	after: string | null,
	savedMode?: number,
	checkout?: string,
): Promise<boolean> {
	const dir = path.dirname(file);
	if (before === null) {
		// The window created the file: remove it, if it is still the window's.
		await revertHooks.beforeWrite?.(file);
		if (!matches(await readDisk(file, checkout), after)) return false;
		await fs.unlink(file);
		return true;
	}
	await assertNoSymlinkPath(file, checkout);
	// A random name created exclusively ("wx"): never follows or reuses a path someone else made.
	const temp = path.join(dir, `.${path.basename(file)}.borg-undo-${crypto.randomUUID()}`);
	let targetMode: number | undefined = savedMode !== undefined ? savedMode & POSIX_PERM_MASK : undefined;
	if (targetMode === undefined) {
		try {
			const stat = await fs.lstat(file);
			if (stat.isSymbolicLink()) throw new SymlinkError(SYMLINK_REASON);
			targetMode = stat.mode & POSIX_PERM_MASK;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	const finalMode = targetMode ?? DEFAULT_RESTORE_MODE;
	await fs.mkdir(dir, { recursive: true });
	try {
		await fs.writeFile(temp, before, { encoding: "utf8", mode: finalMode, flag: "wx" });
		// Re-apply explicitly so process.umask() cannot strip execute or read bits (e.g. 0o755).
		await fs.chmod(temp, finalMode);
		await revertHooks.beforeWrite?.(file);
		if (!matches(await readDisk(file, checkout), after)) return false;
		if (after === null) {
			// The window deleted the file: bring it back without replacing one made since.
			await fs.link(temp, file);
		} else {
			await fs.rename(temp, file);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		await fs.rm(temp, { force: true });
	}
}
