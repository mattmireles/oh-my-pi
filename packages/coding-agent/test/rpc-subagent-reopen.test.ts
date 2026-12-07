import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import {
	handleRpcMessageSubagent,
	handleRpcSessionChange,
	handleRpcSteerSubagent,
	type RpcSessionChangeCommand,
	type RpcSessionChangeSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcSubagentRegistry,
	readRpcSubagentTranscript,
	transcriptEndsMidTurn,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

/**
 * Finished subagents stay messageable and readable after their session is reopened: a switch away and back, or a
 * process that opens the journal fresh. Every case runs the real persisted scan over journals on disk; only the
 * cold-revive factory is replaced by one that rebuilds a recording session from the transcript.
 */

type Entry = Record<string, unknown>;

const TS = "2026-12-06T10:00:00.000Z";
const header = (id: string): Entry => ({ type: "session", version: 3, id, timestamp: TS, cwd: "/tmp" });
const init = (): Entry => ({
	type: "session_init",
	id: "si",
	parentId: null,
	timestamp: TS,
	agent: "task",
	task: "do the work",
	systemPrompt: ["system"],
});
const user = (text: string): Entry => ({
	type: "message",
	id: `u-${text.length}`,
	parentId: null,
	timestamp: TS,
	message: { role: "user", content: text },
});
const assistant = (stopReason: string, content: unknown[] = [{ type: "text", text: "done" }]): Entry => ({
	type: "message",
	id: `a-${stopReason}`,
	parentId: null,
	timestamp: TS,
	message: { role: "assistant", content, stopReason },
});
const toolResult = (toolName: string, text = "ok"): Entry => ({
	type: "message",
	id: `t-${toolName}`,
	parentId: null,
	timestamp: TS,
	message: { role: "toolResult", toolCallId: "c1", toolName, content: [{ type: "text", text }] },
});
const toolCall = (name: string) => ({ type: "toolCall", id: "c1", name, arguments: {} });
const finished = (): Entry[] => [header("sub"), init(), user("task"), assistant("stop")];

describe("finished subagents after a session is reopened", () => {
	let dir: string;
	let bus: EventBus;
	let roots: Map<string, string>;
	let current: string | undefined;
	let registry: RpcSubagentRegistry;
	let revivals: string[];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-reopen-"));
		roots = new Map();
		revivals = [];
		bus = new EventBus();
		registry = new RpcSubagentRegistry(
			bus,
			() => {},
			() => current,
		);
		// What the engine installs: a parked ref restored from disk is rebuilt from its journal when messaged.
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async ref => {
				const sessionFile = ref.sessionFile;
				if (!sessionFile) return undefined;
				if (!(await SessionManager.peekSessionInit(sessionFile))?.init) return undefined;
				return async () => {
					revivals.push(ref.id);
					return {
						isStreaming: false,
						subscribe: () => () => {},
						prompt: async () => true,
						deliverIrcMessage: async (message: IrcMessage) => {
							fs.appendFileSync(
								sessionFile,
								`${JSON.stringify({ type: "message", id: message.id, timestamp: TS, message: { role: "user", content: message.body } })}\n`,
							);
							return "woken";
						},
						dispose: async () => {},
					} as never;
				};
			},
			() => 0,
		);
	});

	afterEach(() => {
		registry.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		removeSyncWithRetries(dir);
	});

	function write(file: string, entries: Entry[], mtime?: number): void {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		if (mtime !== undefined) fs.utimesSync(file, mtime / 1000, mtime / 1000);
	}

	/** A main session journal `<name>.jsonl` and the subagent journals of its artifacts tree `<name>/`. */
	function session(name: string, children: Record<string, Entry[]> = {}): string {
		const root = path.join(dir, `${name}.jsonl`);
		write(root, [header(`${name}-id`)]);
		for (const [child, entries] of Object.entries(children)) write(path.join(dir, name, `${child}.jsonl`), entries);
		roots.set(name, root);
		return root;
	}

	function open(name: string): void {
		current = roots.get(name);
		registry.clear();
	}

	const transcriptOf = (file: string) => readRpcSubagentTranscript(file);

	test("a fresh process opening the journal messages and reads a finished subagent", async () => {
		const root = session("main", { SubagentA: finished() });
		const file = path.join(dir, "main", "SubagentA.jsonl");
		current = root;

		// Nothing known yet, and nothing scanned until a host asks.
		expect(registry.getTranscriptSessionFile("SubagentA")).toBeUndefined();
		expect(AgentRegistry.global().list()).toEqual([]);

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "also check empty input")).resolves.toBeUndefined();

		expect(revivals).toEqual(["SubagentA"]);
		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("idle");
		expect(JSON.stringify((await transcriptOf(file)).messages)).toContain("also check empty input");
	});

	test("get_subagent_messages by id and by file reads a finished subagent after reopen", async () => {
		const root = session("main", { SubagentA: finished() });
		const file = path.join(dir, "main", "SubagentA.jsonl");
		current = root;

		expect(() => registry.resolveSessionFile({ subagentId: "SubagentA" })).toThrow("Unknown subagent");
		await registry.ensureKnown({ subagentId: "SubagentA" });
		expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(file);
		expect((await transcriptOf(registry.resolveSessionFile({ subagentId: "SubagentA" }))).messages).toHaveLength(2);

		// By file, with a roster that has not seen the id.
		const byFile = new RpcSubagentRegistry(
			new EventBus(),
			() => {},
			() => root,
		);
		try {
			expect(() => byFile.resolveSessionFile({ sessionFile: file })).toThrow("Unknown subagent session file");
			await byFile.ensureKnown({ sessionFile: file });
			expect(byFile.resolveSessionFile({ sessionFile: file })).toBe(file);
			// An arbitrary path is never added.
			await byFile.ensureKnown({ sessionFile: path.join(dir, "elsewhere.jsonl") });
			expect(() => byFile.resolveSessionFile({ sessionFile: path.join(dir, "elsewhere.jsonl") })).toThrow();
		} finally {
			byFile.dispose();
		}
	});

	test("messages a finished subagent after switch_session away and back, never the other session's", async () => {
		const a = session("alpha", { SubagentA: finished() });
		const b = session("beta", { SubagentB: finished() });
		const fileA = path.join(dir, "alpha", "SubagentA.jsonl");
		current = a;
		const fake = {
			switchSession: async (sessionPath: string) => {
				current = sessionPath;
				return true;
			},
		} as unknown as RpcSessionChangeSession;
		const switchTo = async (sessionPath: string) =>
			handleRpcSessionChange(fake, { type: "switch_session", sessionPath } as RpcSessionChangeCommand, registry);

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "first")).resolves.toBeUndefined();
		await switchTo(b);
		// The switch scanned nothing and the roster dropped session A's subagent.
		await expect(handleRpcMessageSubagent(registry, "SubagentA", "wrong session")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
		await expect(handleRpcMessageSubagent(registry, "SubagentB", "second")).resolves.toBeUndefined();
		await switchTo(a);
		await expect(handleRpcMessageSubagent(registry, "SubagentB", "wrong session")).resolves.toBe(
			"Subagent not available: SubagentB",
		);
		await expect(handleRpcMessageSubagent(registry, "SubagentA", "again")).resolves.toBeUndefined();

		const text = JSON.stringify((await transcriptOf(fileA)).messages);
		expect(text).toContain("first");
		expect(text).toContain("again");
		expect(text).not.toContain("wrong session");
		expect(JSON.stringify((await transcriptOf(path.join(dir, "beta", "SubagentB.jsonl"))).messages)).not.toContain(
			"wrong session",
		);
	});

	test("switch_session itself scans nothing", async () => {
		const a = session("alpha", { SubagentA: finished() });
		const b = session("beta", { SubagentB: finished() });
		current = a;
		const fake = {
			switchSession: async (sessionPath: string) => {
				current = sessionPath;
				return true;
			},
		} as unknown as RpcSessionChangeSession;
		await handleRpcSessionChange(
			fake,
			{ type: "switch_session", sessionPath: b } as RpcSessionChangeCommand,
			registry,
		);
		expect(AgentRegistry.global().list()).toEqual([]);
		expect(registry.getTranscriptSessionFile("SubagentB")).toBeUndefined();
	});

	test("finished subagents stay out of the running roster", async () => {
		current = session("main", { SubagentA: finished() });
		await registry.hydratePersistedTranscripts();

		expect(registry.getTranscriptSessionFile("SubagentA")).toBeDefined();
		expect(registry.getSubagents()).toEqual([]);
		await expect(handleRpcSteerSubagent(registry, "SubagentA", "steer")).resolves.toBe(
			"Subagent not running: SubagentA",
		);
	});

	test("a killed subagent stays refused but readable", async () => {
		current = session("main", { SubagentA: finished() });
		const file = path.join(dir, "main", "SubagentA.jsonl");
		fs.writeFileSync(`${file}.tombstone`, "");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("aborted");
		expect(revivals).toEqual([]);
		expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(file);
		expect((await transcriptOf(file)).messages).toHaveLength(2);
	});

	test("header-only and missing journals are unknown; a deleted one reads empty and is not woken", async () => {
		current = session("main", {
			HeaderOnly: [header("h")],
			Contract: [header("c"), init()],
			Gone: finished(),
		});
		await expect(handleRpcMessageSubagent(registry, "HeaderOnly", "hi")).resolves.toBe(
			"Subagent not available: HeaderOnly",
		);
		await expect(handleRpcMessageSubagent(registry, "Nobody", "hi")).resolves.toBe("Subagent not available: Nobody");
		await expect(registry.ensureKnown({ subagentId: "HeaderOnly" })).resolves.toBeUndefined();
		expect(() => registry.resolveSessionFile({ subagentId: "HeaderOnly" })).toThrow("Unknown subagent");

		// Scanned, then the journal disappears before the host reads or messages it.
		await registry.hydratePersistedTranscripts();
		const gone = path.join(dir, "main", "Gone.jsonl");
		fs.rmSync(gone);
		const page = await transcriptOf(registry.resolveSessionFile({ subagentId: "Gone" }));
		expect(page.messages).toEqual([]);
		const failure = await handleRpcMessageSubagent(registry, "Gone", "hi");
		expect(failure).toStartWith("Subagent refused the message: ");
		expect(fs.existsSync(gone)).toBe(false);
		expect(revivals).toEqual([]);
	});

	test("the same id in another session is never taken", async () => {
		const a = session("alpha", { Dup: finished() });
		const b = session("beta", { Dup: finished() });
		const fileA = path.join(dir, "alpha", "Dup.jsonl");
		const fileB = path.join(dir, "beta", "Dup.jsonl");
		open("alpha");
		await registry.hydratePersistedTranscripts();
		expect(registry.getTranscriptSessionFile("Dup")).toBe(fileA);

		current = b;
		registry.clear();
		await expect(handleRpcMessageSubagent(registry, "Dup", "for beta")).resolves.toBeUndefined();

		expect(registry.getTranscriptSessionFile("Dup")).toBe(fileB);
		expect(JSON.stringify((await transcriptOf(fileB)).messages)).toContain("for beta");
		expect(JSON.stringify((await transcriptOf(fileA)).messages)).not.toContain("for beta");
		void a;
	});

	test("reaches the subagents of a subagent", async () => {
		current = session("main", { Parent: finished(), "Parent/Child": finished() });

		await expect(handleRpcMessageSubagent(registry, "Child", "to the child")).resolves.toBeUndefined();

		const child = path.join(dir, "main", "Parent", "Child.jsonl");
		expect(AgentRegistry.global().get("Child")?.parentId).toBe("Parent");
		expect(JSON.stringify((await transcriptOf(child)).messages)).toContain("to the child");
	});

	describe("a subagent that was mid-run when the engine stopped", () => {
		const cases: Array<[string, Entry[]]> = [
			[
				"a tool result nothing answered",
				[header("s"), init(), user("t"), assistant("toolUse", [toolCall("bash")]), toolResult("bash")],
			],
			["a tool call nothing answered", [header("s"), init(), user("t"), assistant("toolUse", [toolCall("bash")])]],
			["a prompt nothing answered", [header("s"), init(), user("t"), assistant("stop"), user("and more")]],
		];
		for (const [name, entries] of cases) {
			test(`is refused with its ${name}, and stays readable`, async () => {
				current = session("main", { Cut: entries });
				const failure = await handleRpcMessageSubagent(registry, "Cut", "hi");
				expect(failure).toBe(
					"Subagent was interrupted mid-turn when its engine stopped, so it cannot take new messages: Cut",
				);
				expect(revivals).toEqual([]);
				const file = registry.resolveSessionFile({ subagentId: "Cut" });
				expect((await transcriptOf(file)).messages.length).toBe(entries.length - 2);
			});
		}

		const finishedEnds: Array<[string, Entry[]]> = [
			["a stopped turn", finished()],
			["an errored turn", [header("s"), init(), user("t"), assistant("error")]],
			[
				"an aborted turn",
				[
					header("s"),
					init(),
					user("t"),
					assistant("toolUse", [toolCall("bash")]),
					toolResult("bash"),
					assistant("aborted"),
				],
			],
			["a yield call", [header("s"), init(), user("t"), assistant("toolUse", [toolCall("yield")])]],
			[
				"a yield result",
				[header("s"), init(), user("t"), assistant("toolUse", [toolCall("yield")]), toolResult("yield")],
			],
		];
		for (const [name, entries] of finishedEnds) {
			test(`is woken when its journal ends in ${name}`, async () => {
				current = session("main", { Done: entries });
				await expect(handleRpcMessageSubagent(registry, "Done", "hi")).resolves.toBeUndefined();
				expect(revivals).toEqual(["Done"]);
			});
		}

		test("reads a last message larger than the first tail window, and skips a line the crash cut", async () => {
			const file = path.join(dir, "tail.jsonl");
			const big = toolResult("bash", "x".repeat(300_000));
			fs.writeFileSync(
				file,
				`${[header("s"), init(), user("t"), assistant("toolUse", [toolCall("bash")]), big].map(entry => JSON.stringify(entry)).join("\n")}\n`,
			);
			expect(await transcriptEndsMidTurn(file)).toBe(true);
			fs.appendFileSync(
				file,
				`${JSON.stringify(assistant("stop"))}\n{"type":"message","id":"cut","message":{"role":"us`,
			);
			expect(await transcriptEndsMidTurn(file)).toBe(false);
			expect(await transcriptEndsMidTurn(path.join(dir, "missing.jsonl"))).toBe(false);
			fs.writeFileSync(file, "");
			expect(await transcriptEndsMidTurn(file)).toBe(false);
		});
	});

	test("keeps the 256 most recent journals", async () => {
		const children: Record<string, Entry[]> = {};
		for (let index = 0; index < 270; index++) children[`Agent${String(index).padStart(3, "0")}`] = finished();
		const root = session("many", children);
		const base = Date.now() - 1_000_000;
		for (let index = 0; index < 270; index++) {
			const stamp = (base + index * 1000) / 1000;
			fs.utimesSync(path.join(dir, "many", `Agent${String(index).padStart(3, "0")}.jsonl`), stamp, stamp);
		}
		current = root;
		await registry.hydratePersistedTranscripts();

		expect(registry.getTranscriptSessionFile("Agent269")).toBeDefined();
		expect(registry.getTranscriptSessionFile("Agent014")).toBeDefined();
		expect(registry.getTranscriptSessionFile("Agent013")).toBeUndefined();
		expect(registry.getTranscriptSessionFile("Agent000")).toBeUndefined();
	});

	test("a hydration that a session change overtakes seeds nothing", async () => {
		current = session("main", { SubagentA: finished() });
		const pending = registry.hydratePersistedTranscripts();
		registry.clear();
		await pending;
		expect(registry.getTranscriptSessionFile("SubagentA")).toBeUndefined();
		// The next lookup scans again.
		await registry.ensureKnown({ subagentId: "SubagentA" });
		expect(registry.getTranscriptSessionFile("SubagentA")).toBeDefined();
	});

	test("one scan per stay, shared by concurrent callers, retried after the session changes", async () => {
		current = session("main", { SubagentA: finished() });
		const first = registry.hydratePersistedTranscripts();
		expect(registry.hydratePersistedTranscripts()).toBe(first);
		await first;
		expect(registry.hydratePersistedTranscripts()).toBe(first);
		registry.clear();
		expect(registry.hydratePersistedTranscripts()).not.toBe(first);
	});

	test("a session with no journal on disk hydrates nothing", async () => {
		current = path.join(dir, "fresh.jsonl");
		await registry.hydratePersistedTranscripts();
		current = undefined;
		await registry.hydratePersistedTranscripts();
		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
	});
});
