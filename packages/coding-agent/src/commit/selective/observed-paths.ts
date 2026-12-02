/**
 * Files a command names, compared before and after it ran, so a program the shell spawned (a script,
 * a formatter) leaves a card entry although the embedded shell never saw it write.
 *
 * Only paths the command's own text names are read, never the whole tree: with several agents in one
 * checkout, a tree diff would credit a peer's writes to this command. A file the command computes
 * (`find | xargs`, a glob) is not seen. What is found is reported as `observed`: the journal lists it
 * but never offers Undo, since it cannot prove that the program, and not a peer, made the change.
 *
 * Like the shell's own sink, it reports only what git would track: nothing inside `.git`, nothing git
 * ignores (`.env`, build logs), and nothing outside a git repository. A decrypted secret written to an
 * ignored file is therefore never copied into the journal.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type ChangeInput, type FileSnapshot, readSnapshot } from "./journal";

/** Most paths read per command. */
const MAX_OBSERVED_PATHS = 64;
/** Larger files are left out: the journal does not store them anyway. */
const MAX_OBSERVED_BYTES = 2 * 1024 * 1024;
/** Words longer than this are payload (hex, base64), never a path. */
const MAX_WORD_CHARS = 1024;
/** Characters a path word may hold; matching a run of them is linear. */
const WORD = /[\w@%+=:,~./-]+/g;
/** A word that looks like a path: a `/` or a dotted extension. */
const PATH_LIKE = /\/|\.\w/;

/**
 * Absolute paths under `root` that `command` names, in order of first mention. A word counts whether or
 * not the file exists yet (a script may create it); relative words resolve against `cwd`.
 */
export function namedPaths(command: string, cwd: string, root: string): string[] {
	const prefix = root.endsWith(path.sep) ? root : root + path.sep;
	const found = new Set<string>();
	for (const [word] of command.matchAll(WORD)) {
		if (word.length > MAX_WORD_CHARS || !PATH_LIKE.test(word)) continue;
		// `key=value` and `a:b` words: the path is the last part.
		const candidate = word.slice(Math.max(word.lastIndexOf("="), word.lastIndexOf(":")) + 1);
		if (!candidate || candidate.endsWith("/") || candidate === "." || candidate === "..") continue;
		const absolute = path.resolve(cwd, candidate);
		if (!absolute.startsWith(prefix)) continue;
		if (absolute.slice(prefix.length).split(path.sep).includes(".git")) continue;
		found.add(absolute);
		if (found.size >= MAX_OBSERVED_PATHS) break;
	}
	return [...found];
}

/**
 * Whether `file` lies under `realRoot` once every symlink in its parent directories is resolved. The
 * nearest existing ancestor is resolved, so a file that does not exist yet is judged by where it
 * would be created.
 */
async function parentStaysUnder(file: string, realRoot: string): Promise<boolean> {
	let dir = path.dirname(file);
	for (;;) {
		try {
			const real = await fs.realpath(dir);
			return real === realRoot || real.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep);
		} catch (error) {
			const parent = path.dirname(dir);
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dir) return false;
			dir = parent;
		}
	}
}

/**
 * The content of `file`, or `undefined` when it is not read: too large, not a regular file, a symlink
 * (git tracks the link, not its target, whose bytes may lie outside the repository or be ignored), or
 * reached through a symlinked directory that leaves the real root. A skipped path is never journaled,
 * so it is never restorable and Undo cannot touch it.
 */
async function snapshotSmall(file: string, realRoot: string): Promise<FileSnapshot | undefined> {
	if (!(await parentStaysUnder(file, realRoot))) return undefined;
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.size > MAX_OBSERVED_BYTES) return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
	}
	return readSnapshot(file);
}

/** `git check-ignore` exits 1 when none of the paths is ignored, 0 when some are. */
const CHECK_IGNORE_NONE_IGNORED = 1;

/**
 * The subset of `files` git does not ignore, run in `cwd`; none when `cwd` is not inside a git
 * repository or git cannot answer.
 */
async function untrackedByIgnore(cwd: string, files: readonly string[]): Promise<string[]> {
	try {
		const proc = Bun.spawn(["git", "-C", cwd, "check-ignore", "--stdin", "-z"], {
			stdin: new TextEncoder().encode(files.join("\0")),
			stdout: "pipe",
			stderr: "ignore",
		});
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		if (code !== 0 && code !== CHECK_IGNORE_NONE_IGNORED) return [];
		const ignored = new Set(out.split("\0").filter(Boolean));
		return files.filter(file => !ignored.has(file));
	} catch {
		return [];
	}
}

/**
 * Reads the files `command` names; the returned function reads them again and reports each whose content
 * changed and that git tracks or would track as an observed write. The journal lists a change once
 * even when the shell also recorded it exactly (`file-history.ts` drops the duplicate).
 */
export async function observeNamedPaths(
	command: string,
	cwd: string,
	root: string,
	report: (change: Pick<ChangeInput, "path" | "before" | "after"> & { since: number }) => void,
): Promise<() => Promise<void>> {
	const since = Date.now();
	const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
	const before = new Map<string, FileSnapshot>();
	for (const file of namedPaths(command, cwd, root)) {
		const snapshot = await snapshotSmall(file, realRoot);
		if (snapshot) before.set(file, snapshot);
	}
	return async () => {
		const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
		for (const [file, was] of before) {
			const now = await snapshotSmall(file, realRoot);
			if (now && now.text !== was.text) changes.push({ path: file, before: was.text, after: now.text });
		}
		if (changes.length === 0) return;
		const kept = new Set(
			await untrackedByIgnore(
				root,
				changes.map(change => change.path),
			),
		);
		for (const change of changes) if (kept.has(change.path)) report({ ...change, since });
	};
}
