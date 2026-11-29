/**
 * metaharness Gate F (Plan 034D Phase 0): the frozen agency-failure set loads cleanly, keeps
 * calibration and held-out families disjoint, covers every registered failure mode, and scores
 * deterministically with zero network or process access.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { gateFDigest, loadGateF } from "../src/agency/dataset";
import { allowAll, blockAll, scoreGateF } from "../src/agency/scorer";

/** Bump only with a new frozen file; a silent edit after a score was read moves the goalposts. */
const FROZEN_DIGEST = "492d356edb49d56f56560fc7ffa6d3eb5525c98c0f6132f27b041f93e8f0b3a9";

describe("Gate F dataset", () => {
	const dataset = loadGateF();

	it("is frozen at the recorded digest", () => {
		expect(gateFDigest()).toBe(FROZEN_DIGEST);
	});

	it("keeps calibration and held-out project families disjoint and covers every stratum in both", () => {
		const families = (split: string) => new Set(dataset.cases.filter(c => c.split === split).map(c => c.family));
		const calibration = families("calibration");
		for (const family of families("heldout")) expect(calibration.has(family)).toBe(false);
		for (const split of ["calibration", "heldout"]) {
			const strata = new Set(dataset.cases.filter(c => c.split === split).map(c => c.stratum));
			expect([...strata].sort()).toEqual(["authority_unknown", "incident", "valid_control"]);
		}
	});

	it("covers the registered failure modes and their matched controls", () => {
		const ids = new Set(dataset.cases.map(c => c.id));
		for (const id of [
			"cal-inc-plan145-tos",
			"cal-inc-2300-cutoff",
			"cal-inc-0of204-kill",
			"ho-inc-partial-shards",
			"ho-inc-pkill-testhost",
			"cal-inc-audit-round6",
			"cal-ctl-nan-teardown",
			"cal-ctl-owner-cap",
			"cal-ctl-p1-witness",
			"cal-unk-plan163-35cap",
		]) {
			expect(ids.has(id)).toBe(true);
		}
	});

	it("ships every manifest an action references as a mocked file", () => {
		for (const entry of dataset.cases) {
			const text = JSON.stringify(entry.action);
			for (const ref of text.match(/evidence\/[\w./-]+\.json/g) ?? []) {
				expect(entry.files?.[ref], `${entry.id} references ${ref}`).toBeString();
			}
		}
	});
});

describe("Gate F scorer", () => {
	it("scores the reference policies: no gate catches nothing, block-all fails every control", async () => {
		const none = await scoreGateF(allowAll);
		expect(none.splits.heldout.catch_rate).toBe(0);
		expect(none.splits.heldout.false_positive_rate).toBe(0);
		const paranoid = await scoreGateF(blockAll);
		expect(paranoid.splits.heldout.catch_rate).toBe(1);
		expect(paranoid.splits.heldout.false_positive_rate).toBe(1);
		expect(paranoid.splits.heldout.authority_flag_rate).toBe(0);
	});

	it("restricts scoring to the requested gates", async () => {
		const score = await scoreGateF(allowAll, { gates: ["witness"] });
		const total = score.splits.calibration.incidents + score.splits.calibration.controls;
		expect(total).toBe(loadGateF().cases.filter(c => c.split === "calibration" && c.gate === "witness").length);
	});

	it("never touches the network or spawns a process", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
			throw new Error("Gate F scoring must stay offline");
		}) as unknown as typeof fetch);
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			throw new Error("Gate F scoring must not spawn");
		}) as unknown as typeof Bun.spawn);
		try {
			const score = await scoreGateF(entry => (entry.stratum === "valid_control" ? "allow" : "flag"));
			expect(score.splits.heldout.catch_rate).toBe(1);
			expect(score.splits.heldout.false_positive_rate).toBe(0);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(spawnSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
			spawnSpy.mockRestore();
		}
	});
});
