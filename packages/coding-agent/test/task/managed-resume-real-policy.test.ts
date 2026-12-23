/**
 * Contract drift guard for amendment C2 (resumable row claims): the engine's `begin_plan_phase` against the
 * real `borg model policy` of the paired Borg checkout. Skipped only when that checkout is absent.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	createBeginPlanPhaseTool,
	executeBeginPlanPhase,
} from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import { runPolicyOperation } from "@oh-my-pi/pi-coding-agent/task/managed/policy";
import { ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { cleanupTempDirs, git, initRepo, tempDir } from "../helpers/tcodingagen38";
import { memoryStore } from "./managed-phase-fixture";

// The Borg checkout whose real `borg model policy` the contract tests run (override with BORG_POLICY_CHECKOUT).
const BORG_CHECKOUT = process.env.BORG_POLICY_CHECKOUT ?? path.join(os.homedir(), "Documents/GitHub/Borg");
const BORG_CLI = path.join(BORG_CHECKOUT, "apps/cli/bin/borg");
const BORG_FIXTURES = path.join(BORG_CHECKOUT, "apps/cli/tests/fixtures");
const PLAN = "README/Plans/101-policy.md";
const ROUTES = ["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol"];

afterEach(cleanupTempDirs);

describe.skipIf(!existsSync(BORG_CLI))(`real Borg policy CLI, resumable claims (${BORG_CLI})`, () => {
	it("reports the generation and held rows, pauses a live hold nothing here owns, and a rebind frees it at the next generation", async () => {
		const worktree = await tempDir("omp-resume-real-");
		const storeDir = await tempDir("omp-resume-real-store-");
		await initRepo(worktree);
		await Bun.write(
			path.join(worktree, PLAN),
			await Bun.file(path.join(BORG_FIXTURES, "plan-assignments/101-four-column.md")).text(),
		);
		await git(worktree, ["add", "."]);
		await git(worktree, ["commit", "-qm", "plan"]);
		const argv = [
			BORG_CLI,
			"model",
			"policy",
			"--catalog",
			path.join(BORG_FIXTURES, "model-preferences.json"),
			"--overlay",
			path.join(storeDir, "no-overlay.json"),
			"--store",
			path.join(storeDir, "routing.sqlite"),
			"--protocol",
			"2",
		];
		const managed = new ManagedRoot(argv);
		managed.journal.attach(memoryStore());
		const ctx = { sessionManager: { getCwd: () => worktree } } as never;
		const begin = (rebind?: boolean) =>
			createBeginPlanPhaseTool(managed).execute(
				"bind",
				{ path: PLAN, phase: 1, ...(rebind ? { rebind } : {}) },
				undefined,
				ctx,
			);

		const first = await begin();
		const bound = managed.bindings.get(worktree)!;
		expect(bound.generation).toBe(1);
		expect(first.details).toMatchObject({ outstanding: [1], generation: 1 });

		// Another worker claims row 1 through the policy and never settles: Borg holds it live.
		const dispatch = await runPolicyOperation(argv, {
			op: "dispatch",
			root: "other-root",
			call: "c1",
			attempt: 1,
			sessionHarness: "omp",
			binding: {
				cwd: worktree,
				path: bound.path,
				phase: bound.phase,
				digest: bound.digest,
				generation: bound.generation,
				unclaimedRows: [1],
			},
			items: [{ item: "0", agent: "task", rows: [1] }],
			agents: {
				task: {
					offers: ROUTES.map((route, index) => ({
						offer: `offer-${index}`,
						harness: "omp",
						route,
						displayName: route,
						levels: ["low", "medium", "high"],
						pool: null,
					})),
					override: null,
				},
			},
		});
		expect(dispatch.refused).toBeUndefined();

		// This process owns no attempt for it: the phase pauses with the rebind remedy and counts the row held.
		const resumed = await begin();
		const text = (resumed.content[0] as { text: string }).text;
		expect(text).toMatch(/Paused:.*row 1.*held live.*begin_plan_phase with rebind/);
		const same = managed.bindings.get(worktree)!;
		expect(managed.unclaimedRows(same)).toEqual([]);
		expect(managed.pauseReason(same, [1])).toMatch(/rebind/);

		// Host/API rebind without confirmedExit is refused while a live hold exists.
		await expect(
			executeBeginPlanPhase(managed, worktree, { path: PLAN, phase: 1, rebind: true }),
		).rejects.toThrow(/confirmedExit|exited|confirm/i);

		// Host-level rebind with confirmedExit abandons the dead worker's hold and starts the next generation.
		const rebound = await executeBeginPlanPhase(managed, worktree, {
			path: PLAN,
			phase: 1,
			rebind: true,
			confirmedExit: true,
		});
		const next = managed.bindings.get(worktree)!;
		expect(next.generation).toBe(2);
		expect(rebound).toMatchObject({ outstanding: [1], generation: 2 });
		expect(managed.pauseReason(next, [1])).toBeUndefined();
	}, 60_000);
});
