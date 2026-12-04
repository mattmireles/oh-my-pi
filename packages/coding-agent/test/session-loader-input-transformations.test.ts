import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";

// A provider that reports history rewrites repeats its cumulative list on every response. Both load paths
// (common and ≥8MiB streaming) keep one object per distinct record; the entries still serialize to the
// same JSON, so the JSONL, RPC results and rewrites do not change.

const ISO = "2026-06-29T12:00:00.000Z";
const HEADER = { type: "session", version: 3, id: "s1", timestamp: ISO, cwd: "/tmp" };

const removal = (id: string) => ({ type: "reasoning", id, action: "removed", reason: "prefix_mismatch" });

function assistant(id: string, parentId: string, transformations: unknown[] | undefined) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: ISO,
		message: {
			role: "assistant",
			content: [{ type: "text", text: `reply ${id}` }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-x",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
			stopReason: "stop",
			timestamp: 1,
			...(transformations ? { inputTransformations: transformations } : {}),
		},
	};
}

const lines = [
	HEADER,
	assistant("a1", "", [removal("rs_1"), removal("rs_2")]),
	assistant("a2", "a1", [removal("rs_1"), removal("rs_2"), removal("rs_3")]),
	assistant("a3", "a2", [removal("rs_1"), removal("rs_2"), removal("rs_3"), { type: "reasoning", id: "rs_4", path: "input[3]" }]),
	assistant("a4", "a3", undefined),
];
const content = `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;

let dir: string | undefined;
afterEach(() => {
	if (dir) fs.rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

function writeTemp(): string {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-input-transformations-"));
	const file = path.join(dir, "session.jsonl");
	fs.writeFileSync(file, content);
	return file;
}

function transformationsOf(entries: FileEntry[], id: string): unknown[] | undefined {
	const entry = entries.find(candidate => candidate.type === "message" && candidate.id === id);
	if (!entry || entry.type !== "message") throw new Error(`no message ${id}`);
	return (entry.message as { inputTransformations?: unknown[] }).inputTransformations;
}

function expectShared(entries: FileEntry[]): void {
	const a1 = transformationsOf(entries, "a1")!;
	const a2 = transformationsOf(entries, "a2")!;
	const a3 = transformationsOf(entries, "a3")!;
	// Equal records are one object across messages; distinct records stay distinct.
	expect(a2[0]).toBe(a1[0]);
	expect(a2[1]).toBe(a1[1]);
	expect(a3[0]).toBe(a1[0]);
	expect(a3[2]).toBe(a2[2]);
	expect(a1[0]).not.toBe(a1[1]);
	expect(a3[3]).toEqual({ type: "reasoning", id: "rs_4", path: "input[3]" });
	expect(transformationsOf(entries, "a4")).toBeUndefined();
	// Each message keeps its own list, in order.
	expect(a1).not.toBe(a2);
	expect(a3.map(record => (record as { id: string }).id)).toEqual(["rs_1", "rs_2", "rs_3", "rs_4"]);
}

describe("session loader shares repeated inputTransformations", () => {
	it("common path", () => {
		const entries = sessionLoader.parseSessionContent(content).entries;
		expectShared(entries);
		expect(entries.map(entry => JSON.stringify(entry))).toEqual(lines.map(line => JSON.stringify(line)));
	});

	it("streaming path", async () => {
		const loaded = await sessionLoader.loadEntriesFromFileStream(writeTemp());
		expectShared(loaded.entries);
		expect(loaded.entries.map(entry => JSON.stringify(entry))).toEqual(lines.map(line => JSON.stringify(line)));
	});

	it("both paths load identical entries", async () => {
		const common = sessionLoader.parseSessionContent(content).entries;
		const streamed = (await sessionLoader.loadEntriesFromFileStream(writeTemp())).entries;
		expect(streamed).toEqual(common);
	});
});
