/**
 * Plan 034C Phase 1: read-only status polls as cache-safe state registers.
 *
 * `statusRegisterSupersedeKey` gives each recurring status command one key, so
 * the per-turn supersede pass keeps only its newest result. The pass's own
 * cache guards still decide what may be rewritten (never the warm prefix), and
 * `appendStateHistory` keeps every superseded value on disk for temporal lookup.
 * The 18 h replay is a frozen synthetic trace defined below, before measuring.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { SessionEntry, SessionMessageEntry } from "@oh-my-pi/pi-agent-core/compaction";
import {
	appendStateHistory,
	combineSupersedeKeys,
	DEFAULT_PRUNE_CONFIG,
	pruneSupersededToolResults,
	pruneToolOutputs,
	readToolSupersedeKey,
	STATUS_REGISTER_KEY_PREFIX,
	SUPERSEDED_NOTICE,
	type SupersededRecord,
	statusRegisterSupersedeKey,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";

const tokenizer = new Tokenizer();
let counter = 0;

function entry(message: AgentMessage, at: number): SessionMessageEntry {
	return { type: "message", id: `e-${counter++}`, parentId: null, timestamp: new Date(at).toISOString(), message };
}

function assistant(content: AssistantMessage["content"], at: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp: at,
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

/** Tool call + its result, as two entries. */
function call(tool: string, args: Record<string, unknown>, text: string, at: number): SessionMessageEntry[] {
	const id = `call-${counter++}`;
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: id,
		toolName: tool,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: at,
	};
	return [entry(assistant([{ type: "toolCall", id, name: tool, arguments: args }], at), at), entry(result, at)];
}

function text(e: SessionEntry): string {
	const m = (e as SessionMessageEntry).message as ToolResultMessage;
	return m.content.map(b => (b.type === "text" ? b.text : "")).join("");
}

function contextTokens(entries: readonly SessionEntry[]): number {
	let total = 0;
	for (const e of entries) if (e.type === "message") total += tokenizer.countMessage(e.message as AgentMessage);
	return total;
}

const protectedTools = [...DEFAULT_PRUNE_CONFIG.protectedTools];
const tmpDirs: string[] = [];
afterEach(() => {
	delete process.env.BORG_STATE_REGISTERS;
	for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tmpFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "state-registers-"));
	tmpDirs.push(dir);
	return path.join(dir, "local", "state-history.jsonl");
}

describe("statusRegisterSupersedeKey", () => {
	test("keys read-only status polls and nothing else", () => {
		const key = (command: string) => statusRegisterSupersedeKey("bash", { command });
		for (const command of [
			"git status",
			"git status --short",
			"git  status   --porcelain=v1 -b",
			"borg locks",
			"BORG_SESSION=p034c-ctx-01a2 borg who",
			"borg inbox --peek --json",
			"bun scripts/fleet-status.ts",
		]) {
			expect(key(command)).toStartWith(STATUS_REGISTER_KEY_PREFIX);
		}
		expect(key("git status --short")).toBe(key("git   status --short"));
		expect(key("git status")).not.toBe(key("git status --short"));
		for (const command of [
			"borg wait --now", // acknowledges deliveries: never a register
			"borg inbox",
			"git status && git commit -am x",
			"git status; rm -rf build",
			"git diff",
			"",
		]) {
			expect(key(command)).toBeUndefined();
		}
		expect(statusRegisterSupersedeKey("read", { command: "git status" })).toBeUndefined();
	});

	test("BORG_STATE_REGISTERS=off turns every register off", () => {
		process.env.BORG_STATE_REGISTERS = "off";
		expect(statusRegisterSupersedeKey("bash", { command: "git status" })).toBeUndefined();
	});

	test("combines with the read key without collisions", () => {
		const key = combineSupersedeKeys(readToolSupersedeKey, statusRegisterSupersedeKey)!;
		expect(key("read", { path: "src/a.ts" })).toBe("src/a.ts");
		expect(key("bash", { command: "git status" })).toBe(`${STATUS_REGISTER_KEY_PREFIX}git status`);
		expect(combineSupersedeKeys(undefined, undefined)).toBeUndefined();
	});
});

describe("status registers in the per-turn supersede pass", () => {
	test("tail polls keep only the newest value and log every superseded one", () => {
		const t0 = Date.UTC(2026, 10, 29, 10);
		const entries: SessionEntry[] = [];
		for (let i = 0; i < 4; i++)
			entries.push(...call("bash", { command: "git status --short" }, `M step-${i}.py`, t0 + i * 60_000));
		const file = tmpFile();
		const records: SupersededRecord[] = [];
		const sink = appendStateHistory(file);
		const result = pruneSupersededToolResults(entries, tokenizer, {
			supersedeKey: statusRegisterSupersedeKey,
			protectedTools,
			now: t0 + 4 * 60_000,
			onSuperseded: record => {
				records.push(record);
				sink(record);
			},
		});
		expect(result.prunedCount).toBe(3);
		expect([1, 3, 5].map(i => text(entries[i]!))).toEqual([SUPERSEDED_NOTICE, SUPERSEDED_NOTICE, SUPERSEDED_NOTICE]);
		expect(text(entries[7]!)).toBe("M step-3.py");
		expect(records.map(r => r.text)).toEqual(["M step-0.py", "M step-1.py", "M step-2.py"]);
		const lines = fs
			.readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map(l => JSON.parse(l));
		expect(lines.map(l => [l.command, l.text, l.timestamp])).toEqual([
			["git status --short", "M step-0.py", t0],
			["git status --short", "M step-1.py", t0 + 60_000],
			["git status --short", "M step-2.py", t0 + 120_000],
		]);
		// Undo restores what the sink saw, so a failed persist cannot lose a value.
		result.undo();
		expect(text(entries[1]!)).toBe("M step-0.py");
	});

	test("never rewrites a poll inside the warm cache prefix", () => {
		const t0 = Date.UTC(2026, 10, 29, 10);
		const entries: SessionEntry[] = [
			...call("bash", { command: "borg locks" }, "m1 free", t0),
			// 20k tokens of later work: the old poll is deep in the warm, already-sent prefix.
			...call("read", { path: "big.py" }, "x ".repeat(40_000), t0 + 1_000),
			...call("bash", { command: "borg locks" }, "m1 held by qween", t0 + 2_000),
		];
		const records: SupersededRecord[] = [];
		const warm = pruneSupersededToolResults(entries, tokenizer, {
			supersedeKey: statusRegisterSupersedeKey,
			protectedTools,
			now: t0 + 3_000,
			onSuperseded: r => records.push(r),
		});
		expect(warm.prunedCount).toBe(0);
		expect(records).toEqual([]);
		expect(text(entries[1]!)).toBe("m1 free");

		// The age-based pass with the cache guard leaves it too.
		const guarded = pruneToolOutputs(entries, tokenizer, {
			...DEFAULT_PRUNE_CONFIG,
			protectTokens: 0,
			minimumSavings: 0,
			supersedeKey: statusRegisterSupersedeKey,
			cacheWarmSuffixTokens: 8_000,
		});
		// The old poll stays; only the large read in the cold-enough tail is age-pruned.
		expect(text(entries[1]!)).toBe("m1 free");
		expect(guarded.prunedCount).toBe(1);
		expect(text(entries[3]!)).toStartWith("[Output truncated");

		// Once the cache is cold (idle past the flush window) the register may be rewritten.
		const cold = pruneSupersededToolResults(entries, tokenizer, {
			supersedeKey: statusRegisterSupersedeKey,
			protectedTools,
			now: t0 + 2_000 + 2 * 60 * 60_000,
		});
		expect(cold.prunedCount).toBe(1);
	});

	test("honors the prompt-cache lookback bound", () => {
		const t0 = Date.UTC(2026, 10, 29, 10);
		const entries: SessionEntry[] = [...call("bash", { command: "git status" }, "clean", t0)];
		// Many small turns: tiny token suffix, but far more block positions than a 20-position lookback.
		for (let i = 0; i < 30; i++) entries.push(...call("read", { path: `f${i}.py` }, `ok ${i}`, t0 + i + 1));
		entries.push(...call("bash", { command: "git status" }, "M f29.py", t0 + 100));
		const bounded = pruneSupersededToolResults(entries, tokenizer, {
			supersedeKey: statusRegisterSupersedeKey,
			protectedTools,
			now: t0 + 200,
			cacheLookbackPositions: 20,
		});
		expect(bounded.prunedCount).toBe(0);
		expect(text(entries[1]!)).toBe("clean");
	});
});

/**
 * Frozen 18 h supervision trace (defined before measuring): a status poll every
 * 3 minutes rotating `git status --short`, `borg locks`, `borg inbox --peek` and
 * `bun scripts/fleet-status.ts` (360 polls, each about 40 lines of changing
 * state), and a work turn every 15 minutes (72 turns: a ~120-line file read and
 * a short assistant note). The per-turn supersede pass runs after every step
 * with production defaults (8,000-token suffix limit, 20-position lookback,
 * no idle flush inside the trace).
 */
function replay(registers: boolean, history?: string, lookback: number | null = 20) {
	const t0 = Date.UTC(2026, 10, 29, 0);
	const POLL_MS = 3 * 60_000;
	const HOURS = 18;
	const commands = ["git status --short", "borg locks", "borg inbox --peek", "bun scripts/fleet-status.ts"];
	const truth = new Map<string, { at: number; text: string }[]>();
	const entries: SessionEntry[] = [];
	const sink = history === undefined ? undefined : appendStateHistory(history);
	let peak = 0;
	const steps = (HOURS * 60 * 60_000) / POLL_MS;
	for (let i = 0; i < steps; i++) {
		const at = t0 + i * POLL_MS;
		const command = commands[i % commands.length]!;
		const body = Array.from(
			{ length: 40 },
			(_, line) => `${command} row ${line}: shard=${(i * 7 + line) % 1024} step=${i}`,
		).join("\n");
		const value = `t=${new Date(at).toISOString()}\n${body}`;
		truth.set(command, [...(truth.get(command) ?? []), { at, text: value }]);
		entries.push(...call("bash", { command }, value, at));
		if (i % 5 === 4) {
			entries.push(
				...call(
					"read",
					{ path: `src/train_${i}.py` },
					`def step_${i}():\n${"    loss = model(x)\n".repeat(120)}`,
					at + 1,
				),
			);
			entries.push(
				entry(assistant([{ type: "text", text: `Turn ${i}: shard progress looks steady.` }], at + 2), at + 2),
			);
		}
		if (registers) {
			pruneSupersededToolResults(entries, tokenizer, {
				supersedeKey: statusRegisterSupersedeKey,
				protectedTools,
				now: at + 3,
				cacheLookbackPositions: lookback ?? undefined,
				onSuperseded: sink,
			});
		}
		peak = Math.max(peak, contextTokens(entries));
	}

	return { peak, polls: steps, entries, truth, t0, POLL_MS };
}

describe("18 h poll-heavy trace replay", () => {
	/**
	 * Registered result (2026-11-29): the plan's >=30% peak-reduction gate FAILS under
	 * the frozen production config (Anthropic 20-position lookback): 15.1%. The cache
	 * guard correctly refuses to rewrite a register whose previous value is out of
	 * lookback reach, which with four rotating polls is most of them. Without a
	 * lookback bound (providers with no lookback limit) the same trace reaches 74.8%.
	 * These assertions pin the measured values so a regression is visible.
	 */
	test("peak-context reduction on the frozen trace, and 10/10 temporal lookups from state-history.jsonl", () => {
		const baseline = replay(false);
		const file = tmpFile();
		const registered = replay(true, file);
		const reduction = 1 - registered.peak / baseline.peak;
		const unbounded = 1 - replay(true, undefined, null).peak / baseline.peak;
		console.log(
			`[034C replay] polls=${baseline.polls} baselinePeak=${baseline.peak} registersPeak=${registered.peak} reduction=${(reduction * 100).toFixed(1)}% noLookbackBound=${(unbounded * 100).toFixed(1)}%`,
		);
		expect(reduction).toBeGreaterThan(0.1);
		expect(reduction).toBeLessThan(0.3);
		expect(unbounded).toBeGreaterThanOrEqual(0.3);

		// Temporal lookup: "what did <command> report at time T?" — answered from the
		// newest history line at or before T, or the live value still in context.
		const lines = fs
			.readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map(l => JSON.parse(l) as { command: string; timestamp: number; text: string });
		// Every value the session can still see: unblanked results in context plus history lines.
		const known: { command: string; at: number; text: string }[] = lines.map(l => ({
			command: l.command,
			at: l.timestamp,
			text: l.text,
		}));
		for (let k = 0; k + 1 < registered.entries.length; k++) {
			const callMessage = (registered.entries[k] as SessionMessageEntry).message as AssistantMessage;
			const result = (registered.entries[k + 1] as SessionMessageEntry).message as ToolResultMessage;
			if (callMessage.role !== "assistant" || result.role !== "toolResult" || result.toolName !== "bash") continue;
			const toolCall = callMessage.content.find(b => b.type === "toolCall");
			const t = text(registered.entries[k + 1]!);
			if (toolCall?.type !== "toolCall" || t === SUPERSEDED_NOTICE) continue;
			known.push({ command: String(toolCall.arguments.command), at: result.timestamp, text: t });
		}
		let correct = 0;
		const queries = 10;
		for (let q = 0; q < queries; q++) {
			const [command, values] = [...registered.truth.entries()][q % 4]!;
			const at =
				registered.t0 + Math.floor(((q + 1) / (queries + 1)) * registered.polls) * registered.POLL_MS + 90_000;
			const expected = [...values].reverse().find(v => v.at <= at)!.text;
			const answer = known.filter(v => v.command === command && v.at <= at).sort((a, b) => b.at - a.at)[0]?.text;
			if (answer === expected) correct++;
		}
		console.log(`[034C replay] temporalLookup=${correct}/${queries} historyLines=${lines.length}`);
		expect(correct).toBe(queries);
	}, 120_000);
});
