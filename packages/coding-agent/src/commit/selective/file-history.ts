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
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { type ChangeJournal, type ChangeRecord, lineChangeCounts, type ObservedRecord } from "./journal";

export interface FileChangeWindow {
	/** First write to include, epoch ms (inclusive). */
	sinceMs: number;
	/** First write to leave out, epoch ms (exclusive); open-ended when absent. */
	untilMs?: number;
	/** Only this agent's writes (`Main`, a subagent's registry id); every agent's when absent. */
	agent?: string;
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
}

interface PathWindow {
	path: string;
	first: number;
	last: number;
	before: string | null | undefined;
	after: string | null | undefined;
	reason?: string;
}

const REPLACEMENT = "�";
const OBSERVED_REASON =
	"It changed while a command that names it ran, and Borg can't tell which program or agent wrote it.";

/** Each path's window: the content around it, and why it cannot be undone (if so). */
async function pathWindows(journal: ChangeJournal, window: FileChangeWindow): Promise<PathWindow[]> {
	const all = await journal.read();
	const records = all.filter((record): record is ChangeRecord => record.type === "change");
	const until = window.untilMs ?? Number.POSITIVE_INFINITY;
	const inWindow = (record: { at: number; agent: string }) =>
		record.at >= window.sinceMs && record.at < until && (window.agent === undefined || record.agent === window.agent);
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
		const entry: PathWindow = {
			path: file,
			first: chain[firstIndex].at,
			last: chain[lastIndex].at,
			before: selected[0]?.before,
			after: selected[selected.length - 1]?.after,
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

/** The files the window's writes changed, oldest first. */
export async function fileChanges(
	journal: ChangeJournal,
	window: FileChangeWindow & { path?: string; includeText?: boolean },
): Promise<FileChange[]> {
	const windows = await pathWindows(journal, window);
	return windows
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
}

/** The file's bytes, or `null` when it does not exist. */
async function readDisk(file: string): Promise<Buffer | null> {
	try {
		return await fs.readFile(file);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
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
	const result: RevertResult = { restored: [], skipped: [] };
	for (const entry of await pathWindows(journal, window)) {
		if (entry.reason || entry.before === undefined || entry.after === undefined) {
			result.skipped.push({ path: entry.path, reason: entry.reason ?? "Its history can't be replayed." });
			continue;
		}
		const before = entry.before;
		const after = entry.after;
		if (!matches(await readDisk(entry.path), after)) {
			result.skipped.push({ path: entry.path, reason: "It changed after this chat's last edit." });
			continue;
		}
		if (window.dryRun) {
			result.restored.push(entry.path);
			continue;
		}
		try {
			if (await putBack(entry.path, before, after)) {
				journal.recordChange({
					agent: window.agent ?? "Main",
					tool: "revert",
					path: entry.path,
					before: after,
					after: before,
				});
				result.restored.push(entry.path);
			} else {
				result.skipped.push({ path: entry.path, reason: "It changed while Borg was putting it back." });
			}
		} catch (error) {
			result.skipped.push({ path: entry.path, reason: `Couldn't write it: ${String(error)}` });
		}
	}
	await journal.flush();
	return result;
}

/** Writes `before` over a file that still holds `after`. False when it changed in the meantime. */
async function putBack(file: string, before: string | null, after: string | null): Promise<boolean> {
	const dir = path.dirname(file);
	if (before === null) {
		// The window created the file: remove it, if it is still the window's.
		await revertHooks.beforeWrite?.(file);
		if (!matches(await readDisk(file), after)) return false;
		await fs.unlink(file);
		return true;
	}
	// A random name created exclusively ("wx"): never follows or reuses a path someone else made.
	const temp = path.join(dir, `.${path.basename(file)}.borg-undo-${crypto.randomUUID()}`);
	let mode: number | undefined;
	try {
		mode = (await fs.stat(file)).mode & 0o7777;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(temp, before, { encoding: "utf8", mode: mode ?? 0o644, flag: "wx" });
	try {
		await revertHooks.beforeWrite?.(file);
		if (!matches(await readDisk(file), after)) return false;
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
