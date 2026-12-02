import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileChanges, revertFileChanges, revertHooks } from "@oh-my-pi/pi-coding-agent/commit/selective/file-history";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const tempDirs: string[] = [];

afterEach(async () => {
	revertHooks.beforeWrite = undefined;
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

async function setup(): Promise<{ journal: ChangeJournal; repo: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-file-history-"));
	tempDirs.push(root);
	const repo = path.join(root, "repo");
	await fs.mkdir(repo, { recursive: true });
	return { journal: new ChangeJournal(path.join(root, "artifacts")), repo };
}

async function read(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch {
		return null;
	}
}

/** An agent's journaled write, as OMP's edit tools make it. */
async function agentWrite(journal: ChangeJournal, file: string, text: string | null, agent = "Main"): Promise<void> {
	const before = await read(file);
	if (text === null) await fs.rm(file, { force: true });
	else await fs.writeFile(file, text);
	journal.recordChange({ agent, tool: "edit", path: file, before, after: text });
	await journal.flush();
	await Bun.sleep(3);
}

/** A write the journal never sees: the owner, another agent, an editor. */
async function peerWrite(file: string, text: string): Promise<void> {
	await fs.writeFile(file, text);
	await Bun.sleep(3);
}

/** The start of a turn: everything after it is the window. */
async function mark(): Promise<number> {
	await Bun.sleep(3);
	const now = Date.now();
	await Bun.sleep(3);
	return now;
}

describe("file history for Undo", () => {
	it("restores every file of a clean window, and lists them with their line counts", async () => {
		const { journal, repo } = await setup();
		const a = path.join(repo, "a.txt");
		const b = path.join(repo, "b.txt");
		await fs.writeFile(a, "one\ntwo\n");
		const turn = await mark();
		await agentWrite(journal, a, "one\nTWO\nthree\n");
		await agentWrite(journal, b, "new\n");
		const changes = await fileChanges(journal, { sinceMs: turn });
		expect(
			changes.map(change => [
				path.basename(change.path),
				change.status,
				change.added,
				change.removed,
				change.undoable,
			]),
		).toEqual([
			["a.txt", "modified", 2, 1, true],
			["b.txt", "created", 1, 0, true],
		]);
		const result = await revertFileChanges(journal, { sinceMs: turn });
		expect(result.skipped).toEqual([]);
		expect(await read(a)).toBe("one\ntwo\n");
		expect(await read(b)).toBeNull();
	});

	it("never deletes a peer's line written between two agent writes", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "alpha.txt");
		const turn = await mark();
		await agentWrite(journal, file, "alpha\n");
		await peerWrite(file, "alpha\nPEER\n");
		await agentWrite(journal, file, "beta\nPEER\n");
		const [change] = await fileChanges(journal, { sinceMs: turn });
		expect(change.undoable).toBe(false);
		expect(change.reason).toContain("Someone else changed it");
		const result = await revertFileChanges(journal, { sinceMs: turn });
		expect(result.restored).toEqual([]);
		expect(result.skipped.map(skip => skip.path)).toEqual([file]);
		expect(await read(file)).toBe("beta\nPEER\n");
	});

	it("skips a file changed after the agent's last write", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "c.txt");
		await fs.writeFile(file, "base\n");
		const turn = await mark();
		await agentWrite(journal, file, "agent\n");
		await peerWrite(file, "agent\npeer\n");
		const result = await revertFileChanges(journal, { sinceMs: turn });
		expect(result.skipped).toEqual([{ path: file, reason: "It changed after this chat's last edit." }]);
		expect(await read(file)).toBe("agent\npeer\n");
	});

	it("keeps a peer's save that lands between the last check and the write", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "d.txt");
		await fs.writeFile(file, "base\n");
		const turn = await mark();
		await agentWrite(journal, file, "agent\n");
		revertHooks.beforeWrite = async target => {
			if (target === file) await fs.writeFile(file, "peer saved now\n");
		};
		const result = await revertFileChanges(journal, { sinceMs: turn });
		expect(result.restored).toEqual([]);
		expect(await read(file)).toBe("peer saved now\n");
	});

	it("composes: undo a turn, let the agent edit again, then rewind past both", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "e.txt");
		await fs.writeFile(file, "original\n");
		const first = await mark();
		await agentWrite(journal, file, "turn one\n");
		const second = await mark();
		await agentWrite(journal, file, "turn two\n");
		expect((await revertFileChanges(journal, { sinceMs: second })).restored).toEqual([file]);
		expect(await read(file)).toBe("turn one\n");
		await agentWrite(journal, file, "turn three\n");
		const rewind = await revertFileChanges(journal, { sinceMs: first });
		expect(rewind.skipped).toEqual([]);
		expect(await read(file)).toBe("original\n");
	});

	it("restores CRLF text and a large rewrite byte for byte", async () => {
		const { journal, repo } = await setup();
		const crlf = path.join(repo, "f.txt");
		const big = path.join(repo, "g.txt");
		const original = `${Array.from({ length: 3000 }, (_, line) => `line ${line}`).join("\n")}\n`;
		await fs.writeFile(crlf, "﻿x\r\ny\r\n");
		await fs.writeFile(big, original);
		const turn = await mark();
		await agentWrite(journal, crlf, "﻿x\r\nz\r\n");
		await agentWrite(journal, big, original.replaceAll("line", "row"));
		expect((await revertFileChanges(journal, { sinceMs: turn })).skipped).toEqual([]);
		expect(await fs.readFile(crlf)).toEqual(Buffer.from("﻿x\r\ny\r\n", "utf8"));
		expect(await read(big)).toBe(original);
	});

	it("refuses a file that was not valid UTF-8", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "latin1.txt");
		await fs.writeFile(file, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
		const turn = await mark();
		// OMP reads files with a decoder that never fails: the é byte is already lost.
		const decoded = new TextDecoder("utf-8").decode(await fs.readFile(file));
		await fs.writeFile(file, "cafe\n");
		journal.recordChange({ agent: "Main", tool: "edit", path: file, before: decoded, after: "cafe\n" });
		await journal.flush();
		const [change] = await fileChanges(journal, { sinceMs: turn });
		expect(change.undoable).toBe(false);
		expect((await revertFileChanges(journal, { sinceMs: turn })).restored).toEqual([]);
		expect(await read(file)).toBe("cafe\n");
	});

	it("recreates a deleted file and includes a subagent's write", async () => {
		const { journal, repo } = await setup();
		const gone = path.join(repo, "gone.txt");
		const sub = path.join(repo, "sub.txt");
		await fs.writeFile(gone, "keep me\n");
		await fs.writeFile(sub, "before\n");
		const turn = await mark();
		await agentWrite(journal, gone, null);
		await agentWrite(journal, sub, "after\n", "AuthLoader");
		const changes = await fileChanges(journal, { sinceMs: turn });
		expect(changes.map(change => change.status)).toEqual(["deleted", "modified"]);
		expect((await revertFileChanges(journal, { sinceMs: turn })).skipped).toEqual([]);
		expect(await read(gone)).toBe("keep me\n");
		expect(await read(sub)).toBe("before\n");
	});

	it("a dry run checks without writing, and a window leaves earlier turns alone", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "h.txt");
		await fs.writeFile(file, "zero\n");
		await agentWrite(journal, file, "one\n");
		const turn = await mark();
		await agentWrite(journal, file, "two\n");
		expect((await revertFileChanges(journal, { sinceMs: turn, dryRun: true })).restored).toEqual([file]);
		expect(await read(file)).toBe("two\n");
		const [change] = await fileChanges(journal, { sinceMs: turn, includeText: true });
		expect([change.before, change.after]).toEqual(["one\n", "two\n"]);
		await revertFileChanges(journal, { sinceMs: turn });
		expect(await read(file)).toBe("one\n");
	});

	it("lists a program's write as observed and never offers Undo for it", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "s.txt");
		await fs.writeFile(file, "one\n");
		const turn = await mark();
		// A script the shell spawned: found by comparing the file the command named.
		await fs.writeFile(file, "one\ntwo\n");
		journal.recordObserved({
			agent: "Main",
			tool: "bash",
			path: file,
			before: "one\n",
			after: "one\ntwo\n",
			since: turn,
		});
		await journal.flush();
		const [change] = await fileChanges(journal, { sinceMs: turn });
		expect([change.added, change.removed, change.undoable]).toEqual([1, 0, false]);
		expect(change.reason).toContain("program");
		const result = await revertFileChanges(journal, { sinceMs: turn });
		expect(result.restored).toEqual([]);
		expect(await read(file)).toBe("one\ntwo\n");
	});

	it("lists a change once when the shell already journaled it exactly, and keeps its Undo", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "t.txt");
		await fs.writeFile(file, "a\n");
		const turn = await mark();
		await fs.writeFile(file, "a\nb\n");
		journal.recordChange({ agent: "Main", tool: "bash", path: file, before: "a\n", after: "a\nb\n" });
		journal.recordObserved({ agent: "Main", tool: "bash", path: file, before: "a\n", after: "a\nb\n", since: turn });
		const changes = await fileChanges(journal, { sinceMs: turn });
		expect(changes.map(change => [change.added, change.undoable])).toEqual([[1, true]]);
	});

	it("widens an edited file's entry over a program's later write, and turns Undo off for it", async () => {
		const { journal, repo } = await setup();
		const file = path.join(repo, "w.txt");
		await fs.writeFile(file, "one\n");
		const turn = await mark();
		await agentWrite(journal, file, "one\ntwo\n");
		await fs.writeFile(file, "one\ntwo\nthree\n");
		journal.recordObserved({
			agent: "Main",
			tool: "bash",
			path: file,
			before: "one\ntwo\n",
			after: "one\ntwo\nthree\n",
			since: turn,
		});
		const [change] = await fileChanges(journal, { sinceMs: turn, includeText: true });
		expect([change.before, change.after, change.undoable]).toEqual(["one\n", "one\ntwo\nthree\n", false]);
		expect((await revertFileChanges(journal, { sinceMs: turn })).restored).toEqual([]);
	});

	it("filters observed writes by agent, and journals an agent's revert under that agent", async () => {
		const { journal, repo } = await setup();
		const mine = path.join(repo, "mine.txt");
		const other = path.join(repo, "other.txt");
		await fs.writeFile(mine, "x\n");
		const turn = await mark();
		journal.recordObserved({ agent: "Child", tool: "bash", path: other, before: null, after: "y\n", since: turn });
		await agentWrite(journal, mine, "x\nz\n", "Child");
		const child = await fileChanges(journal, { sinceMs: turn, agent: "Child" });
		expect(child.map(change => path.basename(change.path)).sort()).toEqual(["mine.txt", "other.txt"]);
		expect(await fileChanges(journal, { sinceMs: turn, agent: "Main" })).toEqual([]);
		await revertFileChanges(journal, { sinceMs: turn, agent: "Child" });
		const records = (await journal.read()).filter(record => record.type === "change");
		expect(records.at(-1)?.agent).toBe("Child");
	});

	it("limits a window to one agent, and flags a file another agent wrote in between", async () => {
		const { journal, repo } = await setup();
		const solo = path.join(repo, "solo.txt");
		const shared = path.join(repo, "shared.txt");
		await fs.writeFile(solo, "x\n");
		await fs.writeFile(shared, "p\n");
		const turn = await mark();
		await agentWrite(journal, solo, "x\ny\n", "Child");
		await agentWrite(journal, shared, "p\nq\n", "Child");
		await agentWrite(journal, shared, "p\nq\nr\n", "Main");
		await agentWrite(journal, shared, "p\nq\nr\ns\n", "Child");
		const child = await fileChanges(journal, { sinceMs: turn, agent: "Child" });
		expect(child.map(change => [path.basename(change.path), change.undoable])).toEqual([
			["solo.txt", true],
			["shared.txt", false],
		]);
		const main = await fileChanges(journal, { sinceMs: turn, agent: "Main" });
		expect(main.map(change => [path.basename(change.path), change.added])).toEqual([["shared.txt", 1]]);
		expect((await fileChanges(journal, { sinceMs: turn })).length).toBe(2);
	});
});
