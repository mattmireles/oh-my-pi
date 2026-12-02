import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { namedPaths, observeNamedPaths } from "@oh-my-pi/pi-coding-agent/commit/selective/observed-paths";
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
