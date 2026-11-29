/**
 * Hard per-case invariants for `/ratchet` (Plan 034D Phase 0).
 *
 * Reproduces the `run4-unexplored-frontier` probe: 20 slots (10 train + 10 test), latency
 * 10 s -> 5 s, Boolean `exact` parity flag. Before the fix a candidate with 9/10 held-out exact
 * (paired delta -0.10 ±0.2262, inside 95% Student-t noise) or one missing `exact` grade was kept
 * because latency improved. Invariants must fail closed before any statistical ranking.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createRatchetPrelude } from "@oh-my-pi/pi-coding-agent/ratchet/prelude-definition";
import {
	confirmCandidate,
	formatNegativeResultTombstone,
	type GateResult,
	hardFailures,
	normalizeInvariant,
	type RatchetGoal,
	type ResultRow,
	screenCandidates,
} from "@oh-my-pi/pi-coding-agent/ratchet/ratchet";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ExtensionAskDialogResult } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/ask-dialog";

const FLOW = "kernel";
const CASES = Array.from({ length: 20 }, (_, index) => `case_${String(index).padStart(2, "0")}`);
/** Small deterministic jitter so the paired CI has real width, as on hardware. */
const jitter = (id: string) => (Number(id.slice(-2)) % 3) * 0.05;

type Row = Record<string, unknown>;
type RowFor = (id: string) => Row;

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ratchet-inv-"));
	await Bun.write(path.join(root, "eval/cases.jsonl"), CASES.map(id => JSON.stringify({ id })).join("\n"));
	await Bun.write(path.join(root, "eval/run.ts"), "// runner\n");
	await Bun.write(path.join(root, "src/kernel.metal"), "// kernel\n");
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

async function setup(goal: Record<string, unknown>) {
	const session = {
		cwd: root,
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		modelRegistry: { getAll: () => [] },
	} as unknown as ToolSession;
	const prelude = createRatchetPrelude(session);
	const context = {
		hasUI: true,
		ui: {
			askDialog: async (asked: Array<{ id: string; question: string }>): Promise<ExtensionAskDialogResult> => ({
				kind: "submit",
				results: [
					{
						id: asked[0]!.id,
						question: asked[0]!.question,
						options: ["Approve", "Revise", "Abort"],
						multi: false,
						selectedOptions: ["Approve"],
						timedOut: false,
					},
				],
			}),
			input: async () => "typed",
		},
	} as unknown as AgentToolContext;
	const call = async <T>(params: Record<string, unknown>): Promise<T> =>
		(await prelude.invoke({ flow: FLOW, ...params }, { session, toolCallId: "t", context })).details as T;
	await call({ action: "init", cases: ["eval/cases.jsonl"], harness: ["eval/run.ts"], change: ["src/kernel.metal"] });
	await call({ action: "plan", goal, reps: 1, command: "bun eval/run.ts --variant {variant}" });
	const split = await call<{ train_ids: string[]; test_ids: string[] }>({
		action: "split",
		cases: Object.fromEntries(CASES.map(id => [id, "kernel"])),
		test_fraction: 0.5,
		seed: 4,
	});
	for (const stage of ["inputs", "grader", "plan"]) {
		await call({ action: "approve", stage, question: "ok?", preview: `${stage} table` });
	}
	const write = async (variant: string, rowFor: RowFor) => {
		const rows = CASES.map(id => JSON.stringify({ prompt_id: id, rep: 0, ...rowFor(id) }));
		await Bun.write(path.join(root, ".omp/ratchet", FLOW, variant, "results.jsonl"), `${rows.join("\n")}\n`);
	};
	const gate = (variant: string, change = "faster kernel") => call<GateResult>({ action: "gate", variant, change });
	return { split, write, gate };
}

const RUN4_GOAL = { target: "latency_s", hold: ["exact"], invariants: ["exact"] };
const exactRow =
	(latency: number, exact: (id: string) => boolean | undefined = () => true): RowFor =>
	id => {
		const flag = exact(id);
		return { latency_s: latency + jitter(id), grade: flag === undefined ? {} : { exact: flag } };
	};

describe("ratchet hard per-case invariants (run4 20-slot probe)", () => {
	it("keeps the 10/10 exact, 2x faster candidate", async () => {
		const harness = await setup(RUN4_GOAL);
		expect(harness.split.train_ids).toHaveLength(10);
		expect(harness.split.test_ids).toHaveLength(10);
		await harness.write("baseline", exactRow(10));
		expect((await harness.gate("baseline")).decision).toBe("baseline");
		await harness.write("v1", exactRow(5));
		const gate = await harness.gate("v1");
		expect(gate.decision).toBe("keep");
		expect(gate.tombstone).toBeUndefined();
	});

	it("reverts 9/10 held-out exact before Student-t ranking even though latency halves", async () => {
		const harness = await setup(RUN4_GOAL);
		const broken = harness.split.test_ids[3]!;
		await harness.write("baseline", exactRow(10));
		await harness.gate("baseline");
		await harness.write(
			"v1",
			exactRow(5, id => id !== broken),
		);
		const gate = await harness.gate("v1");
		expect(gate.decision).toBe("revert");
		expect(gate.reasons[0]).toContain("before statistical ranking");
		expect(gate.reasons[0]).toContain(`${broken}#0: exact=0 needs == 1`);
		expect(gate.reasons[0]).toContain("1/20 slots");
		// Ranking never ran: no paired deltas were computed for a hard-ineligible candidate.
		expect(gate.deltas).toEqual({});
		expect(gate.best?.variant).toBe("baseline");
		expect(gate.tombstone?.split("\n")).toHaveLength(3);
		expect(gate.tombstone).toStartWith("TOMBSTONE v1: faster kernel");
	});

	it("reverts 9/10 graded (one row missing the exact key) instead of skipping it", async () => {
		const harness = await setup(RUN4_GOAL);
		const ungraded = harness.split.test_ids[0]!;
		await harness.write("baseline", exactRow(10));
		await harness.gate("baseline");
		await harness.write(
			"v1",
			exactRow(5, id => (id === ungraded ? undefined : true)),
		);
		const gate = await harness.gate("v1");
		expect(gate.decision).toBe("revert");
		expect(gate.reasons[0]).toContain(`${ungraded}#0: missing exact`);
	});

	it("requires every hold key on every row even without declared invariants", async () => {
		const harness = await setup({ target: "latency_s", hold: ["exact"] });
		const ungraded = harness.split.train_ids[0]!;
		await harness.write("baseline", exactRow(10));
		await harness.gate("baseline");
		await harness.write(
			"v1",
			exactRow(5, id => (id === ungraded ? undefined : true)),
		);
		const gate = await harness.gate("v1");
		expect(gate.decision).toBe("revert");
		expect(gate.reasons[0]).toContain(`${ungraded}#0: missing exact`);
	});

	it("documents why invariants exist: a statistical hold alone lets 9/10 exact through", async () => {
		const harness = await setup({ target: "latency_s", hold: ["exact"] });
		await harness.write("baseline", exactRow(10));
		await harness.gate("baseline");
		const broken = harness.split.test_ids[3]!;
		await harness.write(
			"v1",
			exactRow(5, id => id !== broken),
		);
		const gate = await harness.gate("v1");
		// -0.10 ±0.2262 is inside 95% noise: the exact registered run4 delta.
		expect(gate.deltas.exact!.test.mean).toBeCloseTo(-0.1, 6);
		expect(gate.deltas.exact!.test.half).toBeCloseTo(0.2262, 4);
		expect(gate.decision).toBe("keep");
	});

	it("enforces numeric bounds such as max_ulp <= 1", async () => {
		const harness = await setup({ target: "latency_s", invariants: [{ metric: "max_ulp", max: 1 }] });
		const drifted = harness.split.train_ids[5]!;
		await harness.write("baseline", id => ({ latency_s: 10 + jitter(id), max_ulp: 0 }));
		await harness.gate("baseline");
		await harness.write("v1", id => ({ latency_s: 5 + jitter(id), max_ulp: id === drifted ? 3 : 1 }));
		const gate = await harness.gate("v1");
		expect(gate.decision).toBe("revert");
		expect(gate.reasons[0]).toContain(`${drifted}#0: max_ulp=3 needs <= 1`);
	});

	it("refuses a baseline whose rows lack a required metric", async () => {
		const harness = await setup(RUN4_GOAL);
		await harness.write(
			"baseline",
			exactRow(10, id => (id === CASES[0] ? undefined : true)),
		);
		await expect(harness.gate("baseline")).rejects.toThrow(/baseline rows lack required metrics/);
	});
});

describe("Best-of-K screening and held-out confirmation", () => {
	const goal: RatchetGoal = {
		target: "latency_s",
		direction: "lower",
		hold: [],
		directions: {},
		invariants: [normalizeInvariant("exact")],
	};
	const train = CASES.slice(0, 10);
	const test = CASES.slice(10);
	const rows = (ids: readonly string[], latency: number, exact: (id: string) => boolean = () => true): ResultRow[] =>
		ids.map(id => ({ prompt_id: id, rep: 0, latency_s: latency + jitter(id), grade: { exact: exact(id) } }));
	const baseline = rows(CASES, 10);

	it("picks the fastest eligible candidate on train and tombstones an invariant-breaking faster one", () => {
		const screen = screenCandidates({
			goal,
			train_ids: train,
			test_ids: test,
			baseline,
			candidates: {
				claude: rows(train, 6),
				codex: rows(train, 3, id => id !== train[2]),
				omp: rows(train, 11),
			},
			hypotheses: { codex: "drop the bounds check" },
		});
		expect(screen.winner).toBe("claude");
		expect(screen.ranked.map(entry => entry.variant)).toEqual(["claude", "codex", "omp"]);
		const codex = screen.ranked.find(entry => entry.variant === "codex")!;
		expect(codex.eligible).toBe(false);
		expect(codex.tombstone).toBe(
			[
				"TOMBSTONE codex: drop the bounds check",
				codex.tombstone!.split("\n")[1],
				`reason: hard invariant failed on 1/10 slots before statistical ranking: ${train[2]}#0: exact=0 needs == 1`,
			].join("\n"),
		);
	});

	it("refuses held-out rows during screening", () => {
		expect(() =>
			screenCandidates({ goal, train_ids: train, test_ids: test, baseline, candidates: { claude: rows(CASES, 6) } }),
		).toThrow(/held-out rows/);
	});

	it("confirms a winner on the untouched test split, and reverts one that breaks exactness there", () => {
		const kept = confirmCandidate({ goal, test_ids: test, variant: "claude", baseline, candidate: rows(test, 6) });
		expect(kept.decision).toBe("keep");
		const broken = confirmCandidate({
			goal,
			test_ids: test,
			variant: "claude",
			baseline,
			candidate: rows(test, 6, id => id !== test[9]),
		});
		expect(broken.decision).toBe("revert");
		expect(broken.tombstone?.split("\n")).toHaveLength(3);
	});

	it("formats tombstones as exactly three single-line fields", () => {
		const tombstone = formatNegativeResultTombstone({
			variant: "v4",
			hypothesis: "fuse\nthe loops",
			deltaSummary: "latency_s -1.2 ±0.3 (up)",
			reason: "exact failed",
		});
		expect(tombstone).toBe("TOMBSTONE v4: fuse the loops\ndelta: latency_s -1.2 ±0.3 (up)\nreason: exact failed");
	});

	it("treats a truncated row's missing grade as an invariant failure", () => {
		const failures = hardFailures(goal, [{ prompt_id: "a", rep: 0, status: "truncated", latency_s: 1 }]);
		expect(failures).toEqual(["a#0: missing exact"]);
	});
});
