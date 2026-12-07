import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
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
import { INTERRUPTED_TURN_ERROR } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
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
/** What the engine persists after a tool call was cut short: a placeholder result that is an error. */
const abortedResult = (toolName: string): Entry => ({
	type: "message",
	id: `ar-${toolName}`,
	parentId: null,
	timestamp: TS,
	message: {
		role: "toolResult",
		toolCallId: "c1",
		toolName,
		isError: true,
		content: [{ type: "text", text: "Tool execution was aborted" }],
	},
});
/** A yield result: `details` as the yield tool returns it (an incremental one lists the sections it filled). */
const yieldResult = (details: unknown, isError = false): Entry => ({
	type: "message",
	id: "yr",
	parentId: null,
	timestamp: TS,
	message: {
		role: "toolResult",
		toolCallId: "c1",
		toolName: "yield",
		isError,
		details,
		content: [{ type: "text", text: "ok" }],
	},
});
const exit = (kind: string, pendingToolCalls?: unknown[]): Entry => ({
	type: "custom",
	id: `x-${kind}`,
	parentId: null,
	timestamp: TS,
	customType: "session_exit",
	data: { reason: "shutdown", kind, recordedAt: TS, ...(pendingToolCalls ? { pendingToolCalls } : {}) },
});
const wake = (body: string, details: Record<string, unknown> = {}): Entry => ({
	type: "custom_message",
	id: `w-${body.length}`,
	parentId: null,
	timestamp: TS,
	customType: "irc:incoming",
	content: `<irc>${body}</irc>`,
	display: true,
	details: { id: "m1", from: "rpc-host", message: body, ...details },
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
	let agentId: string | undefined;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-reopen-"));
		roots = new Map();
		revivals = [];
		agentId = undefined;
		bus = new EventBus();
		registry = new RpcSubagentRegistry(bus, () => {}, { sessionFile: () => current, agentId: () => agentId });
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
		const byFile = new RpcSubagentRegistry(new EventBus(), () => {}, { sessionFile: () => root });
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
		const call = [{ type: "text", text: "running" }, toolCall("bash")];
		const cases: Array<[string, Entry[]]> = [
			[
				"a tool result nothing answered",
				[header("s"), init(), user("t"), assistant("toolUse", [toolCall("bash")]), toolResult("bash")],
			],
			["a tool call nothing answered", [header("s"), init(), user("t"), assistant("toolUse", [toolCall("bash")])]],
			// Adaptive-thinking models run tool calls under `stop`: the loop does, so a cut tail can hold them.
			["tool calls under stopReason stop", [header("s"), init(), user("t"), assistant("stop", call)]],
			["a prompt nothing answered", [header("s"), init(), user("t"), assistant("stop"), user("and more")]],
			[
				"an incremental yield result",
				[
					header("s"),
					init(),
					user("t"),
					assistant("toolUse", [toolCall("yield")]),
					yieldResult({ status: "success", type: ["summary"] }),
				],
			],
			[
				"a failed yield",
				[
					header("s"),
					init(),
					user("t"),
					assistant("toolUse", [toolCall("yield")]),
					yieldResult({ status: "error" }, true),
				],
			],
			[
				"a yield call without its result",
				[header("s"), init(), user("t"), assistant("toolUse", [toolCall("yield")])],
			],
			["a wake prompt nothing answered", [...finished(), wake("also check empty input")]],
			["a wake prompt and a normal exit after it", [...finished(), wake("more"), exit("normal")]],
			["a prompt and a crash exit", [header("s"), init(), user("t"), exit("fatal")]],
			[
				"the abort a graceful stop wrote",
				[
					header("s"),
					init(),
					user("t"),
					{
						...assistant("aborted", []),
						message: {
							role: "assistant",
							content: [],
							stopReason: "aborted",
							errorMessage: INTERRUPTED_TURN_ERROR,
						},
					},
				],
			],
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
				expect((await transcriptOf(file)).entries.length).toBe(entries.length);
			});
		}

		// What the engine really persists when a run ends on its own, however it ends.
		const finishedEnds: Array<[string, Entry[]]> = [
			["a stopped turn", finished()],
			["an errored turn", [header("s"), init(), user("t"), assistant("error")]],
			[
				"an abort mid-stream with a completed tool call (placeholder result after it)",
				[header("s"), init(), user("t"), assistant("aborted", [toolCall("bash")]), abortedResult("bash")],
			],
			[
				"an error mid-stream with a completed tool call (placeholder result after it)",
				[header("s"), init(), user("t"), assistant("error", [toolCall("bash")]), abortedResult("bash")],
			],
			[
				"a provider error nothing was written for, then a normal exit",
				[header("s"), init(), user("t"), toolResult("bash"), exit("normal")],
			],
			["an aborted turn", [header("s"), init(), user("t"), assistant("aborted", [])]],
			[
				"a terminal yield result",
				[
					header("s"),
					init(),
					user("t"),
					assistant("toolUse", [toolCall("yield")]),
					yieldResult({ status: "success" }),
				],
			],
			["a progress note after the answer", [...finished(), wake("progress", { progress: true })]],
			["a broadcast from a peer after the answer", [...finished(), wake("fyi", { broadcast: true })]],
			["a normal exit after the answer", [...finished(), exit("normal")]],
		];
		for (const [name, entries] of finishedEnds) {
			test(`is woken when its journal ends in ${name}`, async () => {
				current = session("main", { Done: entries });
				await expect(handleRpcMessageSubagent(registry, "Done", "hi")).resolves.toBeUndefined();
				expect(revivals).toEqual(["Done"]);
			});
		}

		test("a subagent this process parked after its idle TTL is woken whatever its journal ends in", async () => {
			for (const [name, entries] of [
				["prompt", [header("s"), init(), user("t")]],
				[
					"tool result",
					[header("s"), init(), user("t"), assistant("toolUse", [toolCall("bash")]), toolResult("bash")],
				],
			] as Array<[string, Entry[]]>) {
				const id = `Parked-${name.replace(" ", "")}`;
				current = session(`own-${name.replace(" ", "")}`, { [id]: entries });
				await registry.hydratePersistedTranscripts();
				const ref = AgentRegistry.global().get(id)!;
				// This process ran it and parked it: its lifecycle manager owns the ref.
				AgentLifecycleManager.global().adopt(id, {
					idleTtlMs: 0,
					revive: async () => {
						revivals.push(id);
						return {
							isStreaming: false,
							subscribe: () => () => {},
							prompt: async () => true,
							dispose: async () => {},
						} as never;
					},
				});
				expect(AgentLifecycleManager.global().has(id, ref)).toBe(true);
				// The cold factory refuses (adopted refs revive through their own reviver), so a refusal here
				// would be the engine-stop answer; a delivery attempt is what proves the check was skipped.
				const failure = await handleRpcMessageSubagent(registry, id, "continue");
				expect(failure ?? "").not.toContain("interrupted mid-turn");
			}
		});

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

	test("registers restored subagents under the session's own agent id, not a `main` a shard does not have", async () => {
		current = session("main", { Parent: finished(), "Parent/Child": finished() });
		agentId = "shard:abc";
		await registry.hydratePersistedTranscripts();
		expect(AgentRegistry.global().get("Parent")?.parentId).toBe("shard:abc");
		// A nested subagent stays its parent's child.
		expect(AgentRegistry.global().get("Child")?.parentId).toBe("Parent");
	});

	test("finds every journal when another scan of the same root overlaps (the task tool's roster, the cost hydration)", async () => {
		const children: Record<string, Entry[]> = {};
		for (let index = 0; index < 24; index++) children[`Agent${String(index).padStart(2, "0")}`] = finished();
		current = session("overlap", children);
		const other = registerPersistedSubagents(AgentRegistry.global(), current, { hydrateHistory: false });
		await Promise.all([other, registry.hydratePersistedTranscripts()]);
		for (const id of Object.keys(children)) {
			expect(registry.getTranscriptSessionFile(id)).toBe(path.join(dir, "overlap", `${id}.jsonl`));
		}
		// And the other scan loses none to the roster's.
		const owned = new Map<string, string>();
		const first = registerPersistedSubagents(AgentRegistry.global(), current, { hydrateHistory: false, owned });
		const second = registerPersistedSubagents(AgentRegistry.global(), current, { hydrateHistory: false });
		await Promise.all([first, second]);
		expect([...owned.keys()].sort()).toEqual(Object.keys(children).sort());
		AgentRegistry.resetGlobalForTests();
		const a = new Map<string, string>();
		const b = new Map<string, string>();
		await Promise.all([
			registerPersistedSubagents(AgentRegistry.global(), current, { hydrateHistory: false, owned: a }),
			registerPersistedSubagents(AgentRegistry.global(), current, { hydrateHistory: false, owned: b }),
		]);
		expect(a.size).toBe(24);
		expect(b.size).toBe(24);
	});

	test("a session change that skips clear() does not leave the previous session's subagents answering", async () => {
		const a = session("alpha", { OnlyA: finished(), Dup: finished() });
		const b = session("beta", { Dup: finished() });
		current = a;
		await registry.ensureKnown({ subagentId: "OnlyA" });
		expect(registry.getTranscriptSessionFile("OnlyA")).toBe(path.join(dir, "alpha", "OnlyA.jsonl"));
		// An extension's switch: the session file changes, the roster is not told.
		current = b;
		await registry.ensureKnown({ subagentId: "OnlyA" });
		expect(registry.getTranscriptSessionFile("OnlyA")).toBeUndefined();
		await expect(handleRpcMessageSubagent(registry, "OnlyA", "hi")).resolves.toBe("Subagent not available: OnlyA");
		// The same id now resolves to the new session's journal, and the old session's journal is no selector.
		await registry.ensureKnown({ subagentId: "Dup" });
		expect(registry.resolveSessionFile({ subagentId: "Dup" })).toBe(path.join(dir, "beta", "Dup.jsonl"));
		expect(() => registry.resolveSessionFile({ sessionFile: path.join(dir, "alpha", "Dup.jsonl") })).toThrow();
		expect(revivals).toEqual([]);
	});

	test("a same-id ref of another session that is still running does not hide this session's journal", async () => {
		const a = session("alpha", { Dup: finished() });
		current = session("beta", { Dup: finished() });
		// Session alpha's Dup is still live in this process.
		AgentRegistry.global().register({
			id: "Dup",
			displayName: "Dup",
			kind: "sub",
			session: { isStreaming: true } as never,
			sessionFile: path.join(dir, "alpha", "Dup.jsonl"),
			status: "running",
		});
		void a;
		await registry.hydratePersistedTranscripts();
		// Readable by id and by file; never messageable (the registry ref names the other session's file).
		expect(registry.resolveSessionFile({ subagentId: "Dup" })).toBe(path.join(dir, "beta", "Dup.jsonl"));
		expect(registry.resolveSessionFile({ sessionFile: path.join(dir, "beta", "Dup.jsonl") })).toBe(
			path.join(dir, "beta", "Dup.jsonl"),
		);
		await expect(handleRpcMessageSubagent(registry, "Dup", "hi")).resolves.toBe("Subagent not available: Dup");
		expect(revivals).toEqual([]);
	});

	test("a hydration that failed is not retried by every later miss", async () => {
		current = session("broken", { SubagentA: finished() });
		const tree = path.join(dir, "broken");
		fs.chmodSync(tree, 0o000);
		const readdir = vi.spyOn(fs.promises, "readdir");
		try {
			await registry.ensureKnown({ subagentId: "SubagentA" });
			await registry.ensureKnown({ subagentId: "SubagentB" });
			await registry.ensureKnown({ subagentId: "SubagentC" });
			expect(readdir.mock.calls.filter(([target]) => target === tree).length).toBe(1);
		} finally {
			fs.chmodSync(tree, 0o755);
			readdir.mockRestore();
		}
		// The next session change clears the latch.
		registry.clear();
		await registry.ensureKnown({ subagentId: "SubagentA" });
		expect(registry.getTranscriptSessionFile("SubagentA")).toBeDefined();
	});

	test("a crafted sessionFile selects nothing outside this session's own journals", async () => {
		const a = session("alpha", { SubagentA: finished() });
		const b = session("beta", { SubagentB: finished() });
		current = a;
		const own = path.join(dir, "alpha", "SubagentA.jsonl");
		const foreign = path.join(dir, "beta", "SubagentB.jsonl");
		fs.symlinkSync(foreign, path.join(dir, "alpha", "Link.jsonl"));
		const crafted = [
			foreign,
			path.join(dir, "alpha", "..", "beta", "SubagentB.jsonl"),
			`${path.join(dir, "alpha")}/../alpha/SubagentA.jsonl`,
			path.join(dir, "alpha", "Link.jsonl"),
			`${own}/../../beta/SubagentB.jsonl`,
			b,
			a,
			"../beta/SubagentB.jsonl",
			path.join(dir, "alpha", "Nope.jsonl"),
		];
		for (const sessionFile of crafted) {
			await registry.ensureKnown({ sessionFile });
			expect(() => registry.resolveSessionFile({ sessionFile })).toThrow("Unknown subagent session file");
		}
		// The real one still resolves, and an id of the other session is unknown here.
		await registry.ensureKnown({ sessionFile: own });
		expect(registry.resolveSessionFile({ sessionFile: own })).toBe(own);
		await registry.ensureKnown({ subagentId: "SubagentB" });
		expect(() => registry.resolveSessionFile({ subagentId: "SubagentB" })).toThrow("Unknown subagent");
		await expect(handleRpcMessageSubagent(registry, "SubagentB", "hi")).resolves.toBe(
			"Subagent not available: SubagentB",
		);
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
