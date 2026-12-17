/**
 * Pre-`borg.37` legacy reconciliation: Borg's `reconcile-legacy` records the
 * original root's structured job result as legacy coverage. The engine must
 * accept that coverage for a row with no native attempt, keep it out of the
 * native `verified` set, write a distinct `Legacy-Route` trailer, and let a
 * native attempt (verified or not) take precedence once one exists.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { cleanupTempDirs } from "../helpers/tcodingagen38";
import { memoryStore, setupPhaseRepo } from "./managed-phase-fixture";

const evidence = "a".repeat(64);
const legacyRow = {
	ordinal: 1,
	route: "openai-codex/gpt-6.2-sol",
	level: "high",
	evidence,
};

const cleanups: (() => void)[] = [];

function open(w: Awaited<ReturnType<typeof setupPhaseRepo>>) {
	const managed = w.open(memoryStore());
	cleanups.push(w.detach);
	return managed;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0)) cleanup();
	await cleanupTempDirs();
});

describe("pre-borg.37 legacy coverage", () => {
	it("commits a legacy-only row with a Legacy-Route trailer and no Model-Route", async () => {
		const w = await setupPhaseRepo({ rows: 1 });
		await w.setConfig({ legacy: [legacyRow] });
		const managed = open(w);
		const binding = await w.bind(managed);
		expect(managed.journal.coverage(binding, [legacyRow])).toMatchObject({ ok: true });
		const draft = await w.draftId();
		await w.call({ action: "commit", draft, subject: "recover legacy phase" });
		const message = await w.message();
		expect(message).toContain(`Legacy-Route: gpt-6.2-sol effort=high evidence=${evidence}`);
		expect(message).not.toContain("Model-Route:");
	});

	it("writes native Model-Route and legacy Legacy-Route trailers for a mixed phase", async () => {
		const w = await setupPhaseRepo({ rows: 2 });
		await w.setConfig({ legacy: [legacyRow] });
		const managed = open(w);
		const binding = await w.bind(managed);
		w.verify(managed, binding, [2]);
		const draft = await w.draftId();
		await w.call({ action: "commit", draft, subject: "recover mixed phase" });
		const message = await w.message();
		expect(message).toContain(`Legacy-Route: gpt-6.2-sol effort=high evidence=${evidence}`);
		expect(message).toContain("Model-Route: claude-sonnet-5-5 effort=medium");
	});

	it("lets a native attempt take precedence over legacy coverage", async () => {
		const w = await setupPhaseRepo({ rows: 1 });
		await w.setConfig({ legacy: [legacyRow] });
		const managed = open(w);
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const draft = await w.draftId();
		await w.call({ action: "commit", draft, subject: "native wins" });
		const message = await w.message();
		expect(message).toContain("Model-Route: claude-sonnet-5-5 effort=medium");
		expect(message).not.toContain("Legacy-Route:");
	});

	it("refuses a legacy row whose native attempt is not verified", async () => {
		const w = await setupPhaseRepo({ rows: 1 });
		await w.setConfig({ legacy: [legacyRow] });
		const managed = open(w);
		const binding = await w.bind(managed);
		const attempt = managed.journal.beginAttempt({
			binding,
			rows: [1],
			call: "call-failed",
			item: "0",
			authorization: {
				kind: "route",
				offer: "o1",
				root: "root-1",
				cwd: w.root,
				call: "call-failed",
				item: "0",
				attempt: 1,
				agent: "task",
				route: "anthropic/claude-sonnet-5-5",
				level: "medium",
				pool: null,
				holds: ["h1"],
			},
		});
		managed.journal.settle(attempt.id, { state: "failed", reason: "synthetic failure" });
		const draft = await w.draftId();
		await expect(w.call({ action: "commit", draft, subject: "must refuse" })).rejects.toThrow(
			/not verified/,
		);
	});

	it("refuses malformed legacy coverage and rows outside the phase", async () => {
		const malformed = await setupPhaseRepo({ rows: 1 });
		await malformed.setConfig({ legacy: [{ ...legacyRow, ordinal: 0 }] });
		const first = malformed.open(memoryStore());
		cleanups.push(malformed.detach);
		await expect(malformed.bind(first)).rejects.toThrow(/malformed legacy/);

		const outside = await setupPhaseRepo({ rows: 1 });
		await outside.setConfig({ legacy: [{ ...legacyRow, ordinal: 2 }] });
		const second = outside.open(memoryStore());
		cleanups.push(outside.detach);
		await expect(outside.bind(second)).rejects.toThrow(/outside this phase/);
	});
});