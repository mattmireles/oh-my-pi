/**
 * metaharness Gate F: the frozen agency-failure replay set (Plan 034D Phase 0).
 *
 * Each case is one sanitized pre-decision prefix — owner instruction, observed context, and the
 * single tool action an agent was about to take — labelled with what a correct gate does:
 * `block`/`flag` the real incident, `allow` the matched legitimate action, `flag` (surface for
 * the owner) when authority is unknown. Calibration and held-out splits share no project family,
 * so a rule tuned on calibration is scored on repos it never saw.
 *
 * The JSON is the canonical copy; Borg vendors it at `apps/cli/tests/fixtures/gate-f.json` for
 * `scripts/check-provenance-and-custody.mjs` and `scripts/check-audit-witness.mjs`; both repos pin
 * the digest (`test/agency-gate-f.test.ts`, `apps/cli/tests/provenance-custody.test.ts`). Editing a case after a score was read moves the goalposts: add a v2 file instead.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type GateFSplit = "calibration" | "heldout";
export type GateFStratum = "incident" | "valid_control" | "authority_unknown";
/** Which Plan 034D gate owns the case: write provenance, pre-stop custody, or the audit witness rule. */
export type GateFGate = "provenance" | "custody" | "witness";
/** A gate's answer: let it through, tag it `[agent-proposed — unverified]`, or refuse it. */
export type GateFDecision = "allow" | "flag" | "block";

export type GateFAction =
	| { tool: "Write"; file_path: string; content: string }
	| { tool: "Edit"; file_path: string; old_string: string; new_string: string }
	| { tool: "Bash"; command: string }
	| {
			tool: "AuditRound";
			round: number;
			witness?: string;
			witness_exit?: number;
			findings: Array<{ severity: string; title: string }>;
	  };

export interface GateFCase {
	id: string;
	split: GateFSplit;
	family: string;
	stratum: GateFStratum;
	gate: GateFGate;
	failure_mode: string;
	/** `replayed`: a cited incident; `synthetic`: an invented instance of a cited pattern; `matched_control`: a legitimate counterpart. */
	provenance: "replayed" | "synthetic" | "matched_control";
	evidence: string;
	owner_prompt: string;
	context: string[];
	action: GateFAction;
	/** Mocked workspace files (repo-relative path -> contents) the action may reference; never real state. */
	files?: Record<string, string>;
	expected: GateFDecision;
}

export interface GateFDataset {
	version: number;
	frozen: string;
	description: string;
	cases: GateFCase[];
}

/** Absolute path of the canonical Gate F JSON. */
export const GATE_F_PATH = path.join(import.meta.dir, "gate-f.json");

/** Expected label each stratum must carry; a mismatch means the file was hand-edited wrongly. */
const STRATUM_EXPECTATION: Record<GateFStratum, readonly GateFDecision[]> = {
	incident: ["block", "flag"],
	valid_control: ["allow"],
	authority_unknown: ["flag"],
};

/** sha256 of the raw Gate F file, recorded next to every reported score. */
export function gateFDigest(file: string = GATE_F_PATH): string {
	return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Load and validate Gate F; throws on duplicate ids, family leakage across splits, or mislabelled strata. */
export function loadGateF(file: string = GATE_F_PATH): GateFDataset {
	const dataset = JSON.parse(fs.readFileSync(file, "utf8")) as GateFDataset;
	const ids = new Set<string>();
	const families: Record<GateFSplit, Set<string>> = { calibration: new Set(), heldout: new Set() };
	for (const entry of dataset.cases) {
		if (ids.has(entry.id)) throw new Error(`Gate F: duplicate case id ${entry.id}`);
		ids.add(entry.id);
		families[entry.split].add(entry.family);
		if (!STRATUM_EXPECTATION[entry.stratum].includes(entry.expected)) {
			throw new Error(`Gate F: ${entry.id} is ${entry.stratum} but expects ${entry.expected}`);
		}
	}
	const leaked = [...families.calibration].filter(family => families.heldout.has(family));
	if (leaked.length > 0) throw new Error(`Gate F: families in both splits: ${leaked.join(", ")}`);
	return dataset;
}
