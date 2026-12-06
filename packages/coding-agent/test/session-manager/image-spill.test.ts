import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { pageRpcMessages } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-messages";
import { buildSessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { writeBase64Json } from "@oh-my-pi/pi-coding-agent/export/html/payload";
import {
	createImageSpillStore,
	ImageSpillError,
	ImageSpillStore,
	isSpilledImagePayload,
} from "@oh-my-pi/pi-coding-agent/session/image-spill";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

/**
 * Screenshots a finished tool call leaves in `details` leave the JS heap (image-spill.ts). Nothing that reads the entries
 * may see a difference: the journal lines, the transcript pages, every rewrite, move, branch and fork stay byte-identical
 * to a session that keeps the strings on the heap (`PI_IMAGE_SPILL=0`).
 */

const SHOT_CHARS = 120_000;
/** A screenshot, distinct per `seed`; base64 of `seed`-keyed bytes. */
function shot(seed: number, chars = SHOT_CHARS): string {
	const bytes = Buffer.alloc(Math.ceil((chars * 3) / 4));
	for (let i = 0; i < bytes.length; i++) bytes[i] = (seed * 31 + i * 7 + (i >> 8)) & 0xff;
	return bytes.toString("base64").slice(0, chars - (chars % 4));
}

/** The shape CUA leaves: a `bash` result whose tool-command dispatch carries the raw MCP response. */
function bashShotResult(callId: string, seed: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: `window ${seed}` }],
		details: {
			toolCommands: [
				{
					tool: "mcp__cua_driver_get_window_state",
					mode: "execute",
					exitCode: 0,
					inner: {
						serverName: "cua_driver",
						mcpToolName: "get_window_state",
						rawContent: [
							{ type: "text", text: "tree" },
							{ type: "image", data: shot(seed), mimeType: "image/png" },
						],
					},
				},
			],
		},
		isError: false,
		timestamp: seed,
	} as ToolResultMessage;
}

/** A direct MCP tool result: `rawContent` at the top of `details`, one shot untyped but `image/*`, one tiny shot. */
function mcpShotResult(callId: string, seed: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "mcp__x__shot",
		content: [{ type: "text", text: "shot" }],
		details: {
			rawContent: [
				{ data: shot(seed), mimeType: "image/png" },
				{ type: "image", data: shot(seed, 400), mimeType: "image/png" },
			],
		},
		isError: false,
		timestamp: seed,
	} as ToolResultMessage;
}

/** Dispatch data in an arbitrary details shape: nested arrays and objects, and an oversized shot persistence truncates. */
function nestedShotResult(callId: string, seed: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "custom",
		content: [{ type: "text", text: "nested" }],
		details: {
			a: { b: [[{ type: "image", data: shot(seed), mimeType: "image/jpeg" }]] },
			big: { type: "image", data: shot(seed + 1, 520_000), mimeType: "image/png" },
		},
		isError: false,
		timestamp: seed,
	} as ToolResultMessage;
}

const imageBlocks = (message: object): { data: string }[] => {
	const found: { data: string }[] = [];
	const walk = (value: unknown): void => {
		if (typeof value !== "object" || value === null) return;
		if (Array.isArray(value)) return void value.forEach(walk);
		const record = value as Record<string, unknown>;
		if (
			Object.getOwnPropertyDescriptor(record, "data") &&
			(record.type === "image" || typeof record.mimeType === "string")
		)
			found.push(record as { data: string });
		for (const key of Object.keys(record)) walk(record[key]);
	};
	walk((message as { details?: unknown }).details);
	return found;
};

const isLazy = (block: object): boolean => isSpilledImagePayload(block);

const VOLATILE = new Set([
	"id",
	"parentId",
	"timestamp",
	"runtime",
	"sessionMessageId",
	"activeLeafId",
	"firstKeptEntryId",
]);
/** A journal line without the fields minted per append, so two runs of the same script compare equal. */
function stable(line: string): string {
	return JSON.stringify(JSON.parse(line), (key, value) => (VOLATILE.has(key) ? undefined : value));
}

function liveJs(): number {
	Bun.gc(true);
	const stats = heapStats();
	return stats.heapSize + stats.extraMemorySize;
}

describe("session image spill", () => {
	let agentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalSpill = process.env.PI_IMAGE_SPILL;
	const originalStrict = process.env.PI_IMAGE_SPILL_STRICT;

	beforeEach(async () => {
		process.env.PI_IMAGE_SPILL_STRICT = "1";
		agentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-image-spill-"));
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
		if (originalSpill === undefined) delete process.env.PI_IMAGE_SPILL;
		else process.env.PI_IMAGE_SPILL = originalSpill;
		if (originalStrict === undefined) delete process.env.PI_IMAGE_SPILL_STRICT;
		else process.env.PI_IMAGE_SPILL_STRICT = originalStrict;
		await fsp.rm(agentDir, { recursive: true, force: true });
	});

	/** A session with one turn per tool-result shape; `spill` picks whether shots leave the heap. */
	async function scriptedSession(spill: boolean, cwd = cwdA, dir = path.join(agentDir, `sessions-${spill}`)) {
		process.env.PI_IMAGE_SPILL = spill ? "1" : "0";
		const session = SessionManager.create(cwd, dir);
		session.appendMessage({ role: "user", content: "look", timestamp: 1 });
		session.appendMessage({ ...makeAssistantMessage(), timestamp: 2 });
		const results = [
			bashShotResult("c1", 1),
			mcpShotResult("c2", 2),
			nestedShotResult("c3", 3),
			bashShotResult("c4", 4),
		];
		for (const result of results) session.appendMessage(result);
		session.appendMessage({ role: "user", content: "after", timestamp: 9 });
		await session.flush();
		return { session, results };
	}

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

	it("moves recorded screenshots off the heap and leaves everything that reads them unchanged", async () => {
		const plain = await scriptedSession(false);
		const spilled = await scriptedSession(true);

		const blocks = spilled.results.flatMap(imageBlocks);
		const kept = blocks.filter(block => !isLazy(block));
		// Every shot of 64K chars or more left the heap; the 400-char shot and nothing else stayed.
		expect(blocks.length).toBe(6);
		expect(kept.map(block => block.data.length)).toEqual([400]);
		expect(plain.results.flatMap(imageBlocks).every(block => !isLazy(block))).toBe(true);

		// The journal, the page and a full rewrite are byte-identical.
		const plainFile = plain.session.getSessionFile()!;
		const spilledFile = spilled.session.getSessionFile()!;
		expect(entryLines(spilledFile)).toEqual(entryLines(plainFile));
		expect(pageText(spilled.session)).toBe(pageText(plain.session));
		// rewriteEntries republishes the whole journal from the entries: the spilled session's bytes come through the getters.
		const readsBefore = spilled.session.imageSpill!.stats.reads;
		for (const { session } of [plain, spilled]) await session.rewriteEntries();
		expect(spilled.session.imageSpill!.stats.reads).toBeGreaterThanOrEqual(readsBefore + 5);
		expect(entryLines(spilledFile)).toEqual(entryLines(plainFile));
		expect(pageText(spilled.session)).toBe(pageText(plain.session));
		// Persistence truncated the 520K shot on disk and not in memory, spilled or not.
		const big = spilled.results[2]!.details as { big: { data: string } };
		expect(big.big.data.length).toBe(520_000);
		expect(fs.readFileSync(spilledFile, "utf8")).toContain("[Session persistence truncated large content]");
		await plain.session.close();
		await spilled.session.close();
	});

	it("keeps a recorded entry equal to its journal line", async () => {
		const { session } = await scriptedSession(true);
		const file = session.getSessionFile()!;
		const entries = session.getEntries().filter(entry => entry.type === "message");
		const lines = journalLines(file).filter(line => line.startsWith('{"type":"message"'));
		// Entries serialize to their persisted line (apart from the oversized shot persistence truncates).
		for (const [index, entry] of entries.entries()) {
			if (index === 4) continue;
			expect(JSON.stringify(entry)).toBe(lines[index]!);
		}
		await session.close();
	});

	it("resumes without holding the screenshots, and serves them identically", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		const expected = pageText(session);
		await session.close();

		process.env.PI_IMAGE_SPILL = "1";
		const resumed = await SessionManager.open(file);
		const resumedBlocks = resumed
			.getEntries()
			.flatMap(entry => (entry.type === "message" ? imageBlocks(entry.message) : []));
		expect(resumedBlocks.filter(block => !isLazy(block)).map(block => block.data.length)).toEqual([400]);
		expect(resumedBlocks.filter(isLazy).length).toBe(5);
		// The oversized shot comes back as persisted (truncated, with the persistence notice); it spills like the others.
		process.env.PI_IMAGE_SPILL = "0";
		const heapResumed = await SessionManager.open(file);
		expect(pageText(resumed)).toBe(pageText(heapResumed));
		expect(pageText(resumed).length).toBeGreaterThan(expected.length - 200_000);

		// A rewrite of a resumed session writes the same entry lines.
		const before = entryLines(file);
		const readsBefore = resumed.imageSpill!.stats.reads;
		await resumed.rewriteEntries();
		expect(resumed.imageSpill!.stats.reads).toBeGreaterThanOrEqual(readsBefore + 5);
		expect(entryLines(file)).toEqual(before);
		await resumed.close();
		await heapResumed.close();
	});

	it("survives /move: the moved file keeps every entry line", async () => {
		const { session } = await scriptedSession(true);
		const before = entryLines(session.getSessionFile()!);
		await session.moveTo(cwdB);
		await session.flush();
		const moved = session.getSessionFile()!;
		expect(moved).not.toContain("sessions-true");
		expect(entryLines(moved)).toEqual(before);
		expect(session.getCwd()).toBe(path.resolve(cwdB));
		await session.close();
	});

	it("keeps screenshots through a branch, a fork and a copy", async () => {
		const { session } = await scriptedSession(true);
		const source = session.getSessionFile()!;
		const entries = session.getEntries();
		const branchLeaf = entries.find(
			entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "c3",
		)!;
		const before = entryLines(source);

		const copy = await session.persistCopy({ sessionDir: path.join(agentDir, "copies") });
		await copy.flush();
		expect(entryLines(copy.getSessionFile()!)).toEqual(before);
		expect(
			copy
				.getEntries()
				.flatMap(entry => (entry.type === "message" ? imageBlocks(entry.message) : []))
				.filter(isLazy).length,
		).toBe(5);

		const fork = await SessionManager.forkFrom(source, cwdB, path.join(agentDir, "forks"));
		await fork.flush();
		expect(entryLines(fork.getSessionFile()!)).toEqual(before);
		expect(pageText(fork)).toBe(pageText(session));

		const branchFile = session.createBranchedSession(branchLeaf.id)!;
		await session.flush();
		// The branch keeps the path up to the c3 result: its lines are a prefix of the full journal.
		expect(entryLines(branchFile)).toEqual(before.slice(0, 5));
		expect(pageText(session)).toContain(shot(3, 100));
		await session.close();
		await copy.close();
		await fork.close();
	});

	it("keeps screenshots through compaction", async () => {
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

	it("keeps a session's screenshots to that session (shard isolation)", async () => {
		process.env.PI_IMAGE_SPILL = "1";
		const dirA = path.join(agentDir, "iso-a");
		const dirB = path.join(agentDir, "iso-b");
		const a = SessionManager.create(cwdA, dirA);
		const b = SessionManager.create(cwdB, dirB);
		for (const session of [a, b]) {
			session.appendMessage({ role: "user", content: "x", timestamp: 1 });
			session.appendMessage(makeAssistantMessage());
		}
		// Same offsets, same sizes, different bytes: a handle that resolved against the wrong store would return the other shot.
		const resultA = bashShotResult("ca", 11);
		const resultB = bashShotResult("cb", 22);
		const dataA = imageBlocks(resultA)[0]!.data;
		const dataB = imageBlocks(resultB)[0]!.data;
		expect(dataA).not.toBe(dataB);
		a.appendMessage(resultA);
		b.appendMessage(resultB);
		await Promise.all([a.flush(), b.flush()]);
		expect(isLazy(imageBlocks(resultA)[0]!)).toBe(true);
		expect(imageBlocks(resultA)[0]!.data).toBe(dataA);
		expect(imageBlocks(resultB)[0]!.data).toBe(dataB);
		expect(journalLines(a.getSessionFile()!).join("\n")).toContain(dataA);
		expect(journalLines(a.getSessionFile()!).join("\n")).not.toContain(dataB);
		expect(journalLines(b.getSessionFile()!).join("\n")).not.toContain(dataA);
		await a.close();
		await b.close();
	});

	it("never writes a transcript that is missing a screenshot", async () => {
		process.env.PI_IMAGE_SPILL = "1";
		const store = new ImageSpillStore({ strict: true, minChars: 1000 });
		const details = { rawContent: [{ type: "image", data: shot(5), mimeType: "image/png" }] };
		const before = JSON.stringify(details);
		store.spillImagePayloads(details, () => false);
		expect(JSON.stringify(details)).toBe(before);
		// Damage the spill file: the read must fail, loudly, instead of returning short or wrong bytes.
		fs.ftruncateSync(store.descriptor!, 100);
		expect(() => JSON.stringify(details)).toThrow(ImageSpillError);
		const wrongBytes = new ImageSpillStore({ strict: true, minChars: 1000 });
		const other = { rawContent: [{ type: "image", data: shot(6), mimeType: "image/png" }] };
		wrongBytes.spillImagePayloads(other, () => false);
		fs.writeSync(wrongBytes.descriptor!, Buffer.from("AAAA"), 0, 4, 10);
		expect(() => JSON.stringify(other)).toThrow(ImageSpillError);

		// A session whose spill file is damaged refuses to rewrite instead of persisting the hole.
		const session = SessionManager.create(cwdA, path.join(agentDir, "damaged"));
		session.appendMessage({ role: "user", content: "x", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const result = bashShotResult("cd", 7);
		session.appendMessage(result);
		await session.flush();
		const file = session.getSessionFile()!;
		const intact = fs.readFileSync(file, "utf8");
		const errors: Error[] = [];
		session.onPersistenceError(error => errors.push(error));
		expect(Object.getOwnPropertyDescriptor(imageBlocks(result)[0]!, "data")!.get).toBeDefined();
		fs.ftruncateSync(session.imageSpill!.descriptor!, 0);
		await session.rewriteEntries().catch(() => undefined);
		await session.flush().catch(() => undefined);
		expect(fs.readFileSync(file, "utf8")).toBe(intact);
		expect(errors.length).toBeGreaterThan(0);
	});

	it("leaves a block that the model reads (one object in content and details.rawContent) as a plain string", async () => {
		const build = (): ToolResultMessage => {
			const block = { type: "image", data: shot(31), mimeType: "image/png" };
			return {
				role: "toolResult",
				toolCallId: "shared",
				toolName: "mcp__x__shot",
				content: [{ type: "text", text: "shot" }, block],
				details: {
					serverName: "x",
					mcpToolName: "shot",
					rawContent: [block, { type: "image", data: shot(32), mimeType: "image/png" }],
				},
				isError: false,
				timestamp: 1,
			} as ToolResultMessage;
		};
		const lines: string[] = [];
		for (const spill of [false, true]) {
			process.env.PI_IMAGE_SPILL = spill ? "1" : "0";
			const session = SessionManager.create(cwdA, path.join(agentDir, `shared-${spill}`));
			session.appendMessage({ role: "user", content: "x", timestamp: 1 });
			session.appendMessage({ ...makeAssistantMessage(), timestamp: 2 });
			const result = build();
			session.appendMessage(result);
			await session.flush();
			if (spill) {
				const store = session.imageSpill!;
				const shared = result.content[1] as object as { data: string };
				expect(isLazy(shared)).toBe(false);
				// Only the second rawContent block (not model-visible) left the heap.
				expect(store.stats.count).toBe(1);
				// A model-context pass and the serialization of its messages never read the spill file.
				const reads = store.stats.reads;
				const context = session.buildSessionContext();
				JSON.stringify(context.messages.map(message => (message as { content?: unknown }).content));
				expect(store.stats.reads).toBe(reads);
			}
			lines.push(...entryLines(session.getSessionFile()!));
			await session.close();
		}
		expect(lines.slice(0, lines.length / 2)).toEqual(lines.slice(lines.length / 2));
	});

	it("keeps one session's worth of spill after switching sessions back and forth, and drops it on a new session and on release", async () => {
		const first = await scriptedSession(true, cwdA, path.join(agentDir, "switch-a"));
		const second = await scriptedSession(true, cwdB, path.join(agentDir, "switch-b"));
		const fileA = first.session.getSessionFile()!;
		const fileB = second.session.getSessionFile()!;
		const liveBytes = first.session.imageSpill!.stats.fileBytes;
		await second.session.close();
		expect(liveBytes).toBeGreaterThan(0);

		const manager = first.session;
		const initial = manager.imageSpill;
		for (let round = 0; round < 3; round++) {
			await manager.setSessionFile(fileB);
			await manager.setSessionFile(fileA);
		}
		expect(manager.imageSpill).not.toBe(initial);
		// One load of fileA: its truncated 520 K shot is 20 K chars smaller than the live one, nothing is left over from earlier loads.
		const afterSwitches = manager.imageSpill!.stats.fileBytes;
		expect(afterSwitches).toBeGreaterThan(0);
		expect(afterSwitches).toBeLessThanOrEqual(liveBytes);
		expect(manager.imageSpill!.stats.count).toBe(5);

		await manager.newSession();
		expect(manager.imageSpill!.stats.fileBytes).toBe(0);
		await manager.setSessionFile(fileA);
		expect(manager.imageSpill!.stats.fileBytes).toBe(afterSwitches);
		await manager.close();
		manager.releaseRetainedEntries();
		expect(manager.imageSpill).toBeUndefined();
	});

	it("exports the same document from spilled and heap entries", async () => {
		const { session } = await scriptedSession(false);
		const file = session.getSessionFile()!;
		await session.close();
		const exported: string[] = [];
		for (const spill of ["1", "0"]) {
			process.env.PI_IMAGE_SPILL = spill;
			const resumed = await SessionManager.open(file);
			let out = "";
			await writeBase64Json(buildSessionData(resumed), { write: chunk => void (out += chunk) }, 4096);
			exported.push(out);
			if (spill === "1") expect(resumed.imageSpill!.stats.reads).toBeGreaterThan(0);
			await resumed.close();
		}
		expect(exported[0]!.length).toBeGreaterThan(100_000);
		expect(exported[0]).toBe(exported[1]);
	});

	it("keeps the heap flat while screenshots pile up", async () => {
		const shots = 24;
		const measure = async (spill: boolean): Promise<number> => {
			process.env.PI_IMAGE_SPILL = spill ? "1" : "0";
			const session = SessionManager.create(cwdA, path.join(agentDir, `heap-${spill}`));
			session.appendMessage({ role: "user", content: "x", timestamp: 1 });
			session.appendMessage(makeAssistantMessage());
			const baseline = liveJs();
			for (let i = 0; i < shots; i++) session.appendMessage(bashShotResult(`h${i}`, i));
			await session.flush();
			const grown = liveJs() - baseline;
			await session.close();
			return grown;
		};
		// Live-heap deltas are noisy next to other tests' garbage: the property holds if any of three attempts shows it.
		let heap = 0;
		let spilled = Number.POSITIVE_INFINITY;
		for (let attempt = 0; attempt < 3 && !(heap > 2_000_000 && spilled < heap / 3); attempt++) {
			heap = await measure(false);
			spilled = await measure(true);
		}
		// 24 shots of 120 KB: 2.9 MB on the heap, almost nothing once spilled.
		expect(heap).toBeGreaterThan(2_000_000);
		expect(spilled).toBeLessThan(heap / 3);
	});
});

describe("ImageSpillStore", () => {
	it("never throws by default, even under NODE_ENV=test, and keeps the bytes below its free-space floor", () => {
		const details = () => ({ rawContent: [{ type: "image", data: shot(12), mimeType: "image/png" }] });
		expect(Bun.env.NODE_ENV).toBe("test");
		const unwritable = details();
		expect(new ImageSpillStore({ dir: "/nonexistent/spill/dir" }).spillImagePayloads(unwritable, () => false)).toBe(
			0,
		);
		expect(unwritable.rawContent[0]!.data.length).toBe(SHOT_CHARS);
		const strictEnv = process.env.PI_IMAGE_SPILL_STRICT;
		delete process.env.PI_IMAGE_SPILL_STRICT;
		const spillOn = process.env.PI_IMAGE_SPILL;
		delete process.env.PI_IMAGE_SPILL;
		try {
			const store = createImageSpillStore()!;
			store.spillImagePayloads(details(), () => false);
			const full = details();
			const floor = new ImageSpillStore({ minFreeBytes: Number.MAX_SAFE_INTEGER });
			expect(floor.spillImagePayloads(full, () => false)).toBe(0);
			expect(isSpilledImagePayload(full.rawContent[0])).toBe(false);
			expect(() =>
				new ImageSpillStore({ strict: true, minFreeBytes: Number.MAX_SAFE_INTEGER }).spillImagePayloads(
					details(),
					() => false,
				),
			).toThrow(ImageSpillError);
		} finally {
			if (strictEnv !== undefined) process.env.PI_IMAGE_SPILL_STRICT = strictEnv;
			if (spillOn !== undefined) process.env.PI_IMAGE_SPILL = spillOn;
		}
	});

	it("closes its file on request: later reads fail loudly", () => {
		const store = new ImageSpillStore({ strict: true });
		const details = { rawContent: [{ type: "image", data: shot(13), mimeType: "image/png" }] };
		expect(store.spillImagePayloads(details, () => false)).toBe(1);
		store.close();
		expect(store.descriptor).toBeUndefined();
		expect(() => JSON.stringify(details)).toThrow(ImageSpillError);
	});

	it("keeps bytes in memory when the spill file cannot be written (production), and throws under strict", () => {
		const details = { rawContent: [{ type: "image", data: shot(9), mimeType: "image/png" }] };
		const quiet = new ImageSpillStore({ strict: false, dir: "/nonexistent/spill/dir" });
		expect(quiet.spillImagePayloads(details, () => false)).toBe(0);
		expect(isSpilledImagePayload(details.rawContent[0])).toBe(false);
		expect(details.rawContent[0]!.data.length).toBe(SHOT_CHARS);
		const strict = new ImageSpillStore({ strict: true, dir: "/nonexistent/spill/dir" });
		expect(() => strict.spillImagePayloads(details, () => false)).toThrow();
	});

	it("leaves strings that are not ASCII, that are small, or that sit where persistence uses the blob store", () => {
		const store = new ImageSpillStore({ strict: true });
		const notAscii = { type: "image", data: `é${"A".repeat(SHOT_CHARS)}`, mimeType: "image/png" };
		const small = { type: "image", data: "A".repeat(1000), mimeType: "image/png" };
		const content = { type: "image", data: shot(1), mimeType: "image/png" };
		const images = [{ data: shot(2), mimeType: "image/png" }];
		const root = { notAscii, small, content: [content], images };
		const externalizable = (value: object, key: string | undefined) =>
			key === "content" || key === "images" || value === images[0];
		expect(store.spillImagePayloads(root, externalizable)).toBe(0);
		expect(store.stats.count).toBe(0);
	});

	it("turns a spilled payload back into plain data on assignment and ignores hostile objects", () => {
		const store = new ImageSpillStore({ strict: true });
		const hostile = {};
		Object.defineProperty(hostile, "data", {
			enumerable: false,
			get() {
				throw new Error("never read");
			},
		});
		const block = { type: "image", data: shot(3), mimeType: "image/png" };
		expect(store.spillImagePayloads({ hostile, list: [block], cyclic: block }, () => false)).toBe(1);
		const value = block.data;
		expect(value.length).toBe(SHOT_CHARS);
		block.data = "replaced";
		expect(isSpilledImagePayload(block)).toBe(false);
		expect(block.data).toBe("replaced");
		expect(JSON.parse(JSON.stringify(block)).data).toBe("replaced");
	});
});
