import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { namedPaths, observeNamedPaths } from "@oh-my-pi/pi-coding-agent/commit/selective/observed-paths";
import { fileChanges, revertFileChanges } from "@oh-my-pi/pi-coding-agent/commit/selective/file-history";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

/** A fresh git repository under the real temp path. */
async function gitRepo(): Promise<string> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-observed-")));
	const proc = Bun.spawn(["git", "-C", root, "init", "-q"], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	return root;
}

describe("named paths", () => {
	it("keeps the words that are paths under the root, resolved against the command's directory", () => {
		const found = namedPaths(
			`cd sub && python3 - <<'E'\np='AgentSidebarRows.swift'\nopen('/etc/hosts'); x = 1.5\nE\nrg foo src/ ../../outside.ts`,
			"/repo/sub",
			"/repo",
		);
		expect(found).toContain("/repo/sub/AgentSidebarRows.swift");
		expect(found).not.toContain("/etc/hosts");
		expect(found).not.toContain("/outside.ts");
		expect(found.every(file => file.startsWith("/repo/"))).toBe(true);
	});

	it("never reports an ignored file, a .git path, or anything outside a git repository", async () => {
		const root = await gitRepo();
		const plain = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-observed-plain-")));
		try {
			await fs.writeFile(path.join(root, ".gitignore"), "*.log\n.env\n");
			const seen: string[] = [];
			const command = "gen.sh build.log .env out.txt .git/index.lock";
			const finish = await observeNamedPaths(command, root, root, change => seen.push(path.basename(change.path)));
			for (const name of ["build.log", ".env", "out.txt"]) await fs.writeFile(path.join(root, name), "x\n");
			await finish();
			expect(seen).toEqual(["out.txt"]);

			const outside: string[] = [];
			const finishPlain = await observeNamedPaths("gen.sh out.txt", plain, plain, change =>
				outside.push(change.path),
			);
			await fs.writeFile(path.join(plain, "out.txt"), "x\n");
			await finishPlain();
			expect(outside).toEqual([]);
		} finally {
			await removeWithRetries(root);
			await removeWithRetries(plain);
		}
	});

	it("scans a long payload without a path in linear time", () => {
		const started = performance.now();
		namedPaths(`echo ${"a1,".repeat(40_000)}`, "/repo", "/repo");
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe("observing named paths", () => {
	it("reports a file a spawned program changed or created, and nothing it left alone", async () => {
		const root = await gitRepo();
		try {
			await fs.writeFile(path.join(root, "kept.txt"), "same\n");
			await fs.writeFile(path.join(root, "edited.txt"), "old\n");
			const seen: Array<[string, string | null, string | null]> = [];
			const finish = await observeNamedPaths("python3 run.py kept.txt edited.txt fresh.txt", root, root, change =>
				seen.push([path.basename(change.path), change.before, change.after]),
			);
			await fs.writeFile(path.join(root, "edited.txt"), "new\n");
			await fs.writeFile(path.join(root, "fresh.txt"), "hello\n");
			await finish();
			expect(seen.sort()).toEqual([
				["edited.txt", "old\n", "new\n"],
				["fresh.txt", null, "hello\n"],
			]);
		} finally {
			await removeWithRetries(root);
		}
	});
});

describe("symlinks", () => {
	const SECRET = "TOP-SECRET-TARGET-BYTES\n";

	/** A repo whose tracked paths lead outside it; `outside` holds the target bytes. */
	async function linkedRepo() {
		const root = await gitRepo();
		const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-observed-out-")));
		await fs.writeFile(path.join(outside, "target.txt"), SECRET);
		await fs.mkdir(path.join(outside, "dir"));
		await fs.writeFile(path.join(outside, "dir", "inner.txt"), SECRET);
		await fs.symlink(path.join(outside, "target.txt"), path.join(root, "link.txt"));
		await fs.symlink(path.join(outside, "dir"), path.join(root, "linkdir"));
		const art = await fs.mkdtemp(path.join(os.tmpdir(), "omp-observed-art-"));
		return { root, outside, art, journal: new ChangeJournal(art) };
	}

	async function artifactBytes(dir: string): Promise<string> {
		let all = "";
		for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
			if (entry.isFile()) all += await Bun.file(path.join(entry.parentPath, entry.name)).text();
		}
		return all;
	}

	for (const [label, rel] of [
		["a tracked symlink to a file outside the root", "link.txt"],
		["a path under a symlinked parent directory", "linkdir/inner.txt"],
	] as const) {
		it(`never journals the target bytes behind ${label}, and Undo leaves it alone`, async () => {
			const { root, outside, art, journal } = await linkedRepo();
			try {
				await Bun.spawn(["git", "-C", root, "add", "-f", "link.txt"], { stdout: "ignore", stderr: "ignore" }).exited;
				const turn = Date.now() - 1;
				const target = rel === "link.txt" ? path.join(outside, "target.txt") : path.join(outside, "dir", "inner.txt");
				const finish = await observeNamedPaths(`run.sh ${rel}`, root, root, change =>
					journal.recordObserved({ agent: "Main", tool: "bash", ...change }),
				);
				await fs.writeFile(path.join(root, rel), "CHANGED\n"); // writes through the link
				await finish();
				await journal.flush();
				expect(await fileChanges(journal, { sinceMs: turn })).toEqual([]);
				expect(await artifactBytes(art)).not.toContain("TOP-SECRET");
				expect(await artifactBytes(art)).not.toContain("CHANGED");
				const result = await revertFileChanges(journal, { sinceMs: turn });
				expect(result.restored).toEqual([]);
				expect(await fs.readFile(target, "utf8")).toBe("CHANGED\n");
				expect((await fs.lstat(path.join(root, rel.split("/")[0]))).isSymbolicLink()).toBe(true);
			} finally {
				await removeWithRetries(root);
				await removeWithRetries(outside);
				await removeWithRetries(art);
			}
		});
	}

	it("skips a path whose parent does not exist yet when an ancestor is a symlink out of the root", async () => {
		const { root, outside, art } = await linkedRepo();
		try {
			const seen: string[] = [];
			const finish = await observeNamedPaths("run.sh linkdir/new/x.txt", root, root, change => seen.push(change.path));
			await fs.mkdir(path.join(outside, "dir", "new"));
			await fs.writeFile(path.join(outside, "dir", "new", "x.txt"), SECRET);
			await finish();
			expect(seen).toEqual([]);
		} finally {
			await removeWithRetries(root);
			await removeWithRetries(outside);
			await removeWithRetries(art);
		}
	});

	it("still reports an ordinary file in a real subdirectory", async () => {
		const root = await gitRepo();
		try {
			await fs.mkdir(path.join(root, "sub"));
			await fs.writeFile(path.join(root, "sub", "a.txt"), "old\n");
			const seen: string[] = [];
			const finish = await observeNamedPaths("run.sh sub/a.txt", root, root, change => seen.push(change.path));
			await fs.writeFile(path.join(root, "sub", "a.txt"), "new\n");
			await finish();
			expect(seen).toEqual([path.join(root, "sub", "a.txt")]);
		} finally {
			await removeWithRetries(root);
		}
	});
});
