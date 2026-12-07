import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { heapStats } from "bun:jsc";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { buildSessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { writeBase64Json } from "@oh-my-pi/pi-coding-agent/export/html/payload";
import { pageRpcMessages } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-messages";
import {
	ImageSpillStore,
	isSpilledJsonField,
	jsonByteLength,
	withSpillActivity,
} from "@oh-my-pi/pi-coding-agent/session/image-spill";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { copyForReplication } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { ShellVizState } from "@oh-my-pi/pi-coding-agent/ui/transcript/shell-viz-state";
import { isShellTrace } from "@oh-my-pi/pi-wire";
import { attachShellTrace } from "@oh-my-pi/pi-coding-agent/tools/shell-viz";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

/**
 * A finished bash call's shell trace (`details.trace`) keeps its replay history and compiled units as JSON text in the
 * session's spill file (image-spill.ts). Nothing that reads the entries may see a difference: journal lines, transcript
 * pages, rewrites, exports, move, branch, fork and resume stay byte-identical to `PI_TRACE_SPILL=0`.
 */

type Json = Record<string, unknown>;

/** A trace shaped like the engine's (`ShellTrace`), `events` history records long, with `tag` in every string. */
function trace(tag: string, events: number, extra: Json = {}): Json {
	return {
		v: 1,
		seq: events,
		status: 0,
		rootVpid: 1,
		t_ns: 123456789,
		script: `echo ${tag}`,
		units: [
			{
				id: 0,
				source: `echo ${tag}; ls`,
				syntax: { kind: "list", items: Array.from({ length: 30 }, (_, i) => ({ kind: "cmd", i, tag })) },
				nodes: Array.from({ length: 30 }, (_, i) => ({ id: i, kind: "Cmd", name: `${tag}-${i}` })),
			},
		],
		history: Array.from({ length: events }, (_, i) => ({
			kind: i % 3 === 0 ? "CmdStart" : "Output",
			seq: i,
			vpid: 1,
			text: `line ${i} of ${tag} é — ✓`,
			t_ns: i * 1000,
		})),
		...extra,
	};
}

function bashResult(callId: string, tag: string, events: number, extra?: Json): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: `ran ${tag}` }],
		details: { wallTimeMs: 12, trace: trace(tag, events, extra) },
		isError: false,
		timestamp: events,
	} as ToolResultMessage;
}

const traceOf = (result: ToolResultMessage): Json => (result.details as { trace: Json }).trace;
const isLazy = (result: ToolResultMessage, key: "history" | "units") => isSpilledJsonField(traceOf(result), key);

const VOLATILE = new Set([
	"id",
	"parentId",
	"timestamp",
	"runtime",
	"sessionMessageId",
	"activeLeafId",
	"firstKeptEntryId",
]);
function stable(line: string): string {
	return JSON.stringify(JSON.parse(line), (key, value) => (VOLATILE.has(key) ? undefined : value));
}

function liveJs(): number {
	Bun.gc(true);
	const stats = heapStats();
	return stats.heapSize + stats.extraMemorySize;
}

describe("session trace spill", () => {
	let agentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const saved = {
		PI_TRACE_SPILL: process.env.PI_TRACE_SPILL,
		PI_IMAGE_SPILL: process.env.PI_IMAGE_SPILL,
		PI_IMAGE_SPILL_STRICT: process.env.PI_IMAGE_SPILL_STRICT,
	};

	beforeEach(async () => {
		process.env.PI_IMAGE_SPILL_STRICT = "1";
		delete process.env.PI_TRACE_SPILL;
		delete process.env.PI_IMAGE_SPILL;
		agentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-trace-spill-"));
		setAgentDir(agentDir);
		cwdA = path.join(agentDir, "cwd-a");
		cwdB = path.join(agentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
	});

	afterEach(async () => {
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await fsp.rm(agentDir, { recursive: true, force: true });
	});

	const journalLines = (file: string): string[] => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
	const entryLines = (file: string): string[] =>
		journalLines(file)
			.filter(line => /^\{"type":"(message|compaction)"/.test(line))
			.map(stable);
	const pageText = (session: SessionManager): string => {
		const messages = session.buildSessionContext({ transcript: true }).messages;
		const page = pageRpcMessages(
			messages,
			{ sessionId: "s", leafId: session.getLeafId(), messageCount: messages.length },
			{ limit: 256 },
		);
		return JSON.stringify(page.messages.map(message => ({ ...message, sessionMessageId: undefined })));
	};

	/** A session with one turn per trace shape; `spill` picks whether traces leave the heap. */
	async function scriptedSession(spill: boolean, dir = path.join(agentDir, `sessions-${spill}`)) {
		if (spill) delete process.env.PI_TRACE_SPILL;
		else process.env.PI_TRACE_SPILL = "0";
		const session = SessionManager.create(cwdA, dir);
		session.appendMessage({ role: "user", content: "run", timestamp: 1 });
		session.appendMessage({ ...makeAssistantMessage(), timestamp: 2 });
		const results = [
			bashResult("c1", "one", 40),
			bashResult("c2", "two", 400),
			// Tiny history: its text is under the spill floor, so it stays on the heap.
			bashResult("c3", "three", 2),
			// An old journal's trace: its text is over the persistence cap, no string in it is.
			bashResult("c4", "four", 14_000),
		];
		for (const result of results) session.appendMessage(result);
		session.appendMessage({ role: "user", content: "after", timestamp: 9 });
		await session.flush();
		return { session, results };
	}

	it("moves a recorded trace's history and units off the heap and leaves everything that reads them unchanged", async () => {
		const plain = await scriptedSession(false);
		const spilled = await scriptedSession(true);

		expect(spilled.results.map(r => [isLazy(r, "history"), isLazy(r, "units")])).toEqual([
			[true, true],
			[true, true],
			[false, true],
			[true, true],
		]);
		// Every `units` is over the floor; the 2-event history is the one field too small to be worth a file round trip.
		expect(plain.results.every(r => !isLazy(r, "history") && !isLazy(r, "units"))).toBe(true);
		expect(spilled.session.imageSpill!.stats.traceFields).toBe(7);

		// The object keeps its identity, its key order and its non-JSON bindings.
		const live = traceOf(spilled.results[0]!);
		expect(Object.keys(live)).toEqual(Object.keys(trace("one", 40)));
		const first = spilled.session
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "toolResult")! as {
			message: { details: { trace: Json } };
		};
		expect(live).toBe(first.message.details.trace);

		// The journal, the page, an export and a full rewrite are byte-identical.
		const plainFile = plain.session.getSessionFile()!;
		const spilledFile = spilled.session.getSessionFile()!;
		expect(entryLines(spilledFile)).toEqual(entryLines(plainFile));
		expect(pageText(spilled.session)).toBe(pageText(plain.session));
		const readsBefore = spilled.session.imageSpill!.stats.reads;
		for (const { session } of [plain, spilled]) await session.rewriteEntries();
		expect(spilled.session.imageSpill!.stats.reads).toBeGreaterThanOrEqual(readsBefore + 5);
		expect(entryLines(spilledFile)).toEqual(entryLines(plainFile));
		expect(pageText(spilled.session)).toBe(pageText(plain.session));
		await plain.session.close();
		await spilled.session.close();
	});

	it("exports the same bytes as a session that keeps its traces", async () => {
		const exported: string[] = [];
		for (const spill of ["0", "1"]) {
			process.env.PI_TRACE_SPILL = spill;
			const { session } = await scriptedSession(spill === "1", path.join(agentDir, `export-${spill}`));
			const file = session.getSessionFile()!;
			await session.close();
			const resumed = await SessionManager.open(file);
			resumed.imageSpill?.flushDeferred();
			let out = "";
			await writeBase64Json(buildSessionData(resumed), { write: chunk => void (out += chunk) }, 4096);
			exported.push(out);
			if (spill === "1") expect(resumed.imageSpill!.stats.reads).toBeGreaterThan(0);
			await resumed.close();
		}
		expect(exported[0]!.length).toBeGreaterThan(100_000);
		// The export embeds each run's ids and timestamps; everything else, the trace text included, must match.
		const decoded = (out: string) =>
			JSON.stringify(JSON.parse(Buffer.from(out, "base64").toString("utf8")), (key, value) =>
				VOLATILE.has(key) || key === "leafId" || key === "sessionFile" || key === "header" ? undefined : value,
			);
		expect(decoded(exported[1]!)).toBe(decoded(exported[0]!));
		expect(decoded(exported[0]!)).toContain("line 399 of two");
	});

	it("measures a message's serialized size without reading its spilled traces", async () => {
		const plain = await scriptedSession(false);
		const spilled = await scriptedSession(true);
		const readsBefore = spilled.session.imageSpill!.stats.reads;
		const messages = spilled.session.buildSessionContext({ transcript: true }).messages;
		const expected = plain.session.buildSessionContext({ transcript: true }).messages;
		expect(messages.length).toBe(expected.length);
		for (const [index, message] of messages.entries()) {
			const real = Buffer.byteLength(JSON.stringify(expected[index]), "utf8");
			expect(jsonByteLength(message)).toBe(real);
			// The size of the real serialization (which does read the fields) is the same too.
			expect(Buffer.byteLength(JSON.stringify(message), "utf8")).toBe(real);
		}
		const readsAfterSizing = spilled.session.imageSpill!.stats.reads - readsBefore;
		// Only the 7 real serializations above read fields back (non-ASCII text included); sizing read none.
		expect(readsAfterSizing).toBe(7);
		// A holder shows no extra key, and a field assigned back is measured as the plain value it now is.
		const live = traceOf(spilled.results[0]!);
		expect(Object.keys(live)).toEqual(Object.keys(trace("one", 40)));
		live.history = [{ kind: "x" }];
		expect(jsonByteLength(live)).toBe(Buffer.byteLength(JSON.stringify(live), "utf8"));
		await plain.session.close();
		await spilled.session.close();
	});

	it("keeps a recorded entry equal to its journal line, and a field equal to what was recorded", async () => {
		const { session, results } = await scriptedSession(true);
		const file = session.getSessionFile()!;
		const entries = session.getEntries().filter(entry => entry.type === "message");
		const lines = journalLines(file).filter(line => line.startsWith('{"type":"message"'));
		for (const [index, entry] of entries.entries()) expect(JSON.stringify(entry)).toBe(lines[index]!);
		expect(traceOf(results[1]!).history).toEqual(trace("two", 400).history as unknown[]);
		expect(traceOf(results[1]!).units).toEqual(trace("two", 400).units as unknown[]);
		await session.close();
	});

	it("reads a fresh parse every time, and an assignment makes the field a plain value again", async () => {
		const { session, results } = await scriptedSession(true);
		const live = traceOf(results[0]!);
		const first = live.history as { text: string }[];
		const second = live.history as { text: string }[];
		expect(first).not.toBe(second);
		expect(first).toEqual(second);
		// A reader that mutates what it got changes only its copy.
		first.length = 0;
		expect((live.history as unknown[]).length).toBe(40);
		live.history = [{ kind: "x" }];
		expect(isLazy(results[0]!, "history")).toBe(false);
		expect(live.history).toEqual([{ kind: "x" }]);
		await session.close();
	});

	it("keeps the live-run binding of a trace", async () => {
		process.env.PI_TRACE_SPILL = "1";
		const session = SessionManager.create(cwdA, path.join(agentDir, "binding"));
		session.appendMessage({ role: "user", content: "x", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const result = bashResult("cb", "bound", 60);
		const run = { run: true } as never;
		attachShellTrace(traceOf(result) as never, run);
		session.appendMessage(result);
		await session.flush();
		expect(isLazy(result, "history")).toBe(true);
		const { attachedShellVisualization } = await import("@oh-my-pi/pi-coding-agent/tools/shell-viz");
		expect(attachedShellVisualization(traceOf(result) as never)).toBe(run);
		await session.close();
	});

	it("resumes without holding the traces, reads nothing while loading, and serves them identically", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		const expected = pageText(session);
		await session.close();

		delete process.env.PI_TRACE_SPILL;
		const resumed = await SessionManager.open(file);
		// Opening queued the traces without spilling any: the open path pays nothing.
		expect(resumed.imageSpill!.stats.traceFields).toBe(0);
		resumed.imageSpill!.flushDeferred();
		const results = resumed
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "toolResult")
			.map(entry => (entry as { message: ToolResultMessage }).message);
		expect(results.map(r => [isLazy(r, "history"), isLazy(r, "units")])).toEqual([
			[true, true],
			[true, true],
			[false, true],
			[true, true],
		]);
		// Loading, blob-ref resolution and the persistence checks of a resume parse nothing back.
		expect(resumed.imageSpill!.stats.reads).toBe(0);
		expect(pageText(resumed)).toBe(expected);

		process.env.PI_TRACE_SPILL = "0";
		const heapResumed = await SessionManager.open(file);
		expect(pageText(resumed)).toBe(pageText(heapResumed));

		const before = entryLines(file);
		await resumed.rewriteEntries();
		expect(entryLines(file)).toEqual(before);
		await resumed.close();
		await heapResumed.close();
	});

	it("spills a resumed session's traces in the background, after the host has been quiet", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		await session.close();
		delete process.env.PI_TRACE_SPILL;
		const resumed = await SessionManager.open(file);
		const expected = pageText(resumed);
		const lazy = () => resumed.imageSpill!.stats.traceFields;
		expect(lazy()).toBe(0);
		// A command in flight holds the spill back, however long it runs.
		await withSpillActivity(() => Bun.sleep(450));
		expect(lazy()).toBe(0);
		// Quiet again: the slices run on their own.
		const deadline = Date.now() + 5000;
		while (lazy() < 7 && Date.now() < deadline) await Bun.sleep(50);
		expect(lazy()).toBe(7);
		expect(pageText(resumed)).toBe(expected);
		// Releasing the session drops what was still queued.
		const again = await SessionManager.open(file);
		const store = again.imageSpill!;
		again.releaseRetainedEntries();
		expect(again.imageSpill).toBeUndefined();
		await Bun.sleep(450);
		expect(store.stats.traceFields).toBe(0);
		// Replacing the session on a manager drops the queue too.
		const replaced = await SessionManager.open(file);
		const replacedStore = replaced.imageSpill!;
		await replaced.newSession();
		await Bun.sleep(450);
		expect(replacedStore.stats.traceFields).toBe(0);
		await replaced.close();
		await resumed.close();
	});

	it("appends after a resume without reading the earlier traces back", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		await session.close();
		delete process.env.PI_TRACE_SPILL;
		const resumed = await SessionManager.open(file);
		resumed.imageSpill!.flushDeferred();
		const reads = resumed.imageSpill!.stats.reads;
		resumed.appendMessage({ role: "user", content: "more", timestamp: 50 });
		resumed.appendMessage(bashResult("c9", "nine", 80));
		await resumed.flush();
		// A hot append persists one entry; the old traces are not walked.
		expect(resumed.imageSpill!.stats.reads).toBe(reads);
		await resumed.close();
	});

	it("leaves traces that persistence would rewrite on the heap, and writes the same lines either way", async () => {
		const cases: Json[] = [
			{ note: "blob:sha256:" + "a".repeat(64) },
			{ jsonlEvents: [{ type: "x" }] },
			{ shot: { type: "image", data: "A".repeat(2000), mimeType: "image/png" } },
			{ frames: [{ data: "B".repeat(2000), mimeType: "image/png" }] },
			// One string over the persistence cap: persistence truncates it on disk and not in memory.
			{ script: "x".repeat(600_000) },
		];
		const lines: string[][] = [];
		for (const spill of [false, true]) {
			if (spill) delete process.env.PI_TRACE_SPILL;
			else process.env.PI_TRACE_SPILL = "0";
			const session = SessionManager.create(cwdA, path.join(agentDir, `active-${spill}`));
			session.appendMessage({ role: "user", content: "x", timestamp: 1 });
			session.appendMessage(makeAssistantMessage());
			const results = cases.map((extra, index) => {
				const result = bashResult(`a${index}`, "active", 60, { history: undefined, ...extra });
				// A history that carries the case as an event, so the field's text names it.
				(traceOf(result) as { history: unknown[] }).history = [
					{ kind: "Output", ...extra },
					...Array.from({ length: 60 }, (_, i) => ({ i, text: "t".repeat(40) })),
				];
				return result;
			});
			for (const result of results) session.appendMessage(result);
			await session.flush();
			if (spill) {
				// A text naming a rewritten shape is never spilled; the over-cap string alone is the one case the check parses.
				expect(results.slice(0, 4).map(r => isLazy(r, "history"))).toEqual([false, false, false, false]);
				expect(isLazy(results[4]!, "history")).toBe(false);
			}
			await session.rewriteEntries();
			lines.push(entryLines(session.getSessionFile()!));
			await session.close();
		}
		expect(lines[1]).toEqual(lines[0]);
	});

	it("survives /move: the moved file keeps every entry line", async () => {
		const { session } = await scriptedSession(true);
		const before = entryLines(session.getSessionFile()!);
		await session.moveTo(cwdB);
		await session.flush();
		const moved = session.getSessionFile()!;
		expect(moved).not.toContain("sessions-true");
		expect(entryLines(moved)).toEqual(before);
		await session.close();
	});

	it("keeps traces through a branch, a fork and a copy", async () => {
		const { session } = await scriptedSession(true);
		const source = session.getSessionFile()!;
		const before = entryLines(source);
		const branchLeaf = session
			.getEntries()
			.find(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "c2",
			)!;

		const copy = await session.persistCopy({ sessionDir: path.join(agentDir, "copies") });
		await copy.flush();
		expect(entryLines(copy.getSessionFile()!)).toEqual(before);
		const copied = copy
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "toolResult")
			.map(entry => (entry as { message: ToolResultMessage }).message);
		expect(copied.filter(r => isLazy(r, "history")).length).toBe(3);

		const fork = await SessionManager.forkFrom(source, cwdB, path.join(agentDir, "forks"));
		await fork.flush();
		// A fork's inherited traces leave its heap too (its own store, queued after the reset).
		fork.imageSpill!.flushDeferred();
		const forked = fork
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "toolResult")
			.map(entry => (entry as { message: ToolResultMessage }).message);
		expect(forked.filter(r => isLazy(r, "history")).length).toBe(3);
		expect(entryLines(fork.getSessionFile()!)).toEqual(before);
		expect(pageText(fork)).toBe(pageText(session));

		const branchFile = session.createBranchedSession(branchLeaf.id)!;
		await session.flush();
		expect(entryLines(branchFile)).toEqual(before.slice(0, 4));
		await session.close();
		await copy.close();
		await fork.close();
	});

	it("keeps traces through compaction", async () => {
		const plain = await scriptedSession(false);
		const spilled = await scriptedSession(true);
		for (const { session } of [plain, spilled]) {
			const first = session
				.getEntries()
				.find(entry => entry.type === "message" && entry.message.role === "toolResult")!;
			session.appendCompaction("summary", undefined, first.id, 1234);
			session.appendMessage({ role: "user", content: "next", timestamp: 99 });
			await session.flush();
		}
		expect(entryLines(spilled.session.getSessionFile()!)).toEqual(entryLines(plain.session.getSessionFile()!));
		expect(pageText(spilled.session)).toBe(pageText(plain.session));
		await plain.session.close();
		await spilled.session.close();
	});

	it("keeps a session's traces to that session (shard isolation)", async () => {
		const a = SessionManager.create(cwdA, path.join(agentDir, "iso-a"));
		const b = SessionManager.create(cwdB, path.join(agentDir, "iso-b"));
		for (const session of [a, b]) {
			session.appendMessage({ role: "user", content: "x", timestamp: 1 });
			session.appendMessage(makeAssistantMessage());
		}
		// Same offsets, same sizes, different text: a handle resolved against the wrong store would return the other trace.
		const resultA = bashResult("ca", "aaaa", 50);
		const resultB = bashResult("cb", "bbbb", 50);
		a.appendMessage(resultA);
		b.appendMessage(resultB);
		await Promise.all([a.flush(), b.flush()]);
		expect(isLazy(resultA, "history")).toBe(true);
		expect(JSON.stringify(traceOf(resultA).history)).toContain("aaaa");
		expect(JSON.stringify(traceOf(resultA).history)).not.toContain("bbbb");
		expect(JSON.stringify(traceOf(resultB).history)).toContain("bbbb");
		expect(a.imageSpill).not.toBe(b.imageSpill);
		await a.close();
		await b.close();
	});

	it("turns off with PI_TRACE_SPILL=0 and with PI_IMAGE_SPILL=0, and leaves screenshots to PI_IMAGE_SPILL", async () => {
		process.env.PI_TRACE_SPILL = "0";
		const off = SessionManager.create(cwdA, path.join(agentDir, "off"));
		off.appendMessage({ role: "user", content: "x", timestamp: 1 });
		off.appendMessage(makeAssistantMessage());
		const kept = bashResult("k1", "kept", 60);
		off.appendMessage(kept);
		await off.flush();
		expect(isLazy(kept, "history")).toBe(false);
		expect(off.imageSpill?.stats.traceFields).toBe(0);
		await off.close();

		delete process.env.PI_TRACE_SPILL;
		process.env.PI_IMAGE_SPILL = "0";
		const none = SessionManager.create(cwdA, path.join(agentDir, "none"));
		none.appendMessage({ role: "user", content: "x", timestamp: 1 });
		none.appendMessage(makeAssistantMessage());
		const alsoKept = bashResult("k2", "kept", 60);
		none.appendMessage(alsoKept);
		await none.flush();
		expect(isLazy(alsoKept, "history")).toBe(false);
		expect(none.imageSpill).toBeUndefined();
		await none.close();
	});

	it("keeps a trace in memory when the spill cannot be written, and ignores what is not a trace", () => {
		const full = new ImageSpillStore({ minFreeBytes: Number.MAX_SAFE_INTEGER, traces: true });
		const t = trace("x", 60);
		const before = JSON.stringify(t);
		expect(full.spillShellTrace(t, () => true)).toBe(0);
		expect(JSON.stringify(t)).toBe(before);
		expect(Object.getOwnPropertyDescriptor(t, "history")!.get).toBeUndefined();

		const store = new ImageSpillStore({ strict: true, traces: true });
		const hostile = trace("h", 60);
		Object.defineProperty(hostile, "history", {
			enumerable: true,
			configurable: true,
			get() {
				throw new Error("must never be called");
			},
		});
		expect(store.spillShellTrace(hostile, () => true)).toBe(1);
		for (const notTrace of [
			null,
			undefined,
			"x",
			5,
			[1, 2],
			new Map(),
			{ units: [] },
			Object.freeze(trace("f", 60)),
		]) {
			expect(store.spillShellTrace(notTrace, () => true)).toBe(0);
		}
		const off = new ImageSpillStore({ strict: true, traces: false });
		expect(off.spillShellTrace(trace("o", 60), () => true)).toBe(0);
	});

	it("never serves a damaged trace as if it were whole", async () => {
		const store = new ImageSpillStore({ strict: true, traces: true });
		const t = trace("d", 80);
		expect(store.spillShellTrace(t, () => true)).toBe(2);
		fs.writeSync(store.descriptor!, Buffer.from("zz"), 0, 2, 5);
		expect(() => JSON.stringify(t)).toThrow();
		fs.ftruncateSync(store.descriptor!, 10);
		expect(() => t.history).toThrow();
	});

	it("releases the parsed objects: a session of spilled traces holds a fraction of the heap", async () => {
		const build = async (spill: boolean) => {
			if (spill) delete process.env.PI_TRACE_SPILL;
			else process.env.PI_TRACE_SPILL = "0";
			const session = SessionManager.create(cwdA, path.join(agentDir, `heap-${spill}`));
			session.appendMessage({ role: "user", content: "x", timestamp: 1 });
			session.appendMessage(makeAssistantMessage());
			for (let i = 0; i < 40; i++) session.appendMessage(bashResult(`h${i}`, `heap${i}`, 600));
			await session.flush();
			return session;
		};
		const baseline = liveJs();
		const plain = await build(false);
		const plainBytes = liveJs() - baseline;
		const spilled = await build(true);
		const spilledBytes = liveJs() - baseline - plainBytes;
		expect(spilledBytes).toBeLessThan(plainBytes / 3);
		await plain.close();
		await spilled.close();
	});

	it("measures a trace with an own __proto__ key exactly", async () => {
		const events = Array.from({ length: 80 }, (_, i) => ({ kind: "Output", seq: i, text: `line ${i} é` }));
		// JSON.parse makes `__proto__` an own data property, as a foreign journal can.
		const foreign = JSON.parse(
			`{"v":1,"seq":1,"t_ns":1,"script":"x","__proto__":{"polluted":"yes"},"units":[],"history":${JSON.stringify(events)}}`,
		) as Json;
		const store = new ImageSpillStore({ strict: true, traces: true });
		expect(store.spillShellTrace(foreign, () => true)).toBe(1);
		const message = { role: "toolResult", toolName: "bash", content: [], details: { trace: foreign } };
		expect(jsonByteLength(message)).toBe(Buffer.byteLength(JSON.stringify(message), "utf8"));
		expect(JSON.stringify(message)).toContain('"__proto__":{"polluted":"yes"}');
	});

	it("leaves a spilled trace a plain object to walkers (the collab replication copy walks into it)", async () => {
		const { session, results } = await scriptedSession(true);
		const plain = await scriptedSession(false);
		const entryOf = (manager: SessionManager) =>
			manager
				.getEntries()
				.find(entry => entry.type === "message" && (entry.message as ToolResultMessage).toolCallId === "c2")!;
		const copy = copyForReplication(entryOf(session)) as { message: { details: { trace: Json } } };
		const copyOfPlain = copyForReplication(entryOf(plain.session));
		// Not an opaque `{ toJSON }` leaf: the copy has the trace's own fields, spilled ones read through their getters.
		expect(copy.message.details.trace.v).toBe(1);
		expect(copy.message.details.trace.history).toEqual(trace("two", 400).history as unknown[]);
		expect(stable(JSON.stringify(copy))).toBe(stable(JSON.stringify(copyOfPlain)));
		expect(Object.hasOwn(traceOf(results[1]!), "toJSON")).toBe(false);
		await session.close();
		await plain.session.close();
	});

	it("does not let one long command hold the drain back for ever", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		await session.close();
		delete process.env.PI_TRACE_SPILL;
		const resumed = await SessionManager.open(file);
		const store = resumed.imageSpill!;
		let during = -1;
		// A command that runs far longer than the hold (a dev server through RPC bash).
		await withSpillActivity(async () => {
			await Bun.sleep(1000);
			expect(store.stats.traceFields).toBe(0);
			const deadline = Date.now() + 3500;
			while (store.stats.traceFields < 7 && Date.now() < deadline) await Bun.sleep(50);
			during = store.stats.traceFields;
		});
		expect(during).toBe(7);
		await resumed.close();
	});

	it("spills a trace field again once it was assigned back to a plain value", () => {
		const store = new ImageSpillStore({ strict: true, traces: true });
		const t = trace("again", 80);
		expect(store.spillShellTrace(t, () => true)).toBe(2);
		t.history = trace("again", 90).history;
		expect(isSpilledJsonField(t, "history")).toBe(false);
		expect(store.spillShellTrace(t, () => true)).toBe(1);
		expect(isSpilledJsonField(t, "history")).toBe(true);
		expect((t.history as unknown[]).length).toBe(90);
	});

	it("closes the probe store when the fresh read of an open throws", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		await session.close();
		delete process.env.PI_TRACE_SPILL;
		class Flaky extends FileSessionStorage {
			reads = 0;
			override async readText(target: string): Promise<string> {
				if (++this.reads >= 2) throw new Error("second read fails");
				return super.readText(target);
			}
		}
		const storage = new Flaky();
		const close = vi.spyOn(ImageSpillStore.prototype, "close");
		try {
			await expect(SessionManager.open(file, undefined, storage, { throwIfMissing: true })).rejects.toThrow(
				"second read fails",
			);
			expect(close).toHaveBeenCalled();
		} finally {
			close.mockRestore();
		}
	});

	it("reads a trace field once to validate it, and a replay reads its history once", async () => {
		let reads = 0;
		const history = Array.from({ length: 80 }, (_, i) => ({ t_ns: i * 1000 }));
		const countedHistory = (owner: Json, events: unknown[] = history): Json => {
			Object.defineProperty(owner, "history", {
				enumerable: true,
				get() {
					reads++;
					return events;
				},
			});
			return owner;
		};
		// A valid, empty trace whose history is a getter: validating it reads the field once, not twice.
		const valid = countedHistory({ v: 1, seq: 1, t_ns: 1, script: "x", units: [] }, []);
		expect(isShellTrace(valid)).toBe(true);
		expect(reads).toBe(1);
		reads = 0;
		const counted = countedHistory({ v: 1, seq: 1, t_ns: 1, script: "x", units: [] });
		const state = new ShellVizState(() => counted as never);
		state.action("play");
		await Bun.sleep(500);
		state.stop();
		// The action reads it, the cache once more; not one read per 80 ms tick.
		expect(reads).toBeLessThanOrEqual(3);
	});
});
