/**
 * Plan 079 Phase 4 audit fixes (§2, §3, amendment C2): the root's armed state and bound phases persist
 * in the session journal and come back unconfirmed after a restart; `/new` and session switches move the
 * journal with the transcript; `begin_plan_phase` merges the policy's generation and held rows with the
 * journal; and a phase commit is gated by the worktree it lands in, not by the session's directory.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ManagedSessionGate } from "@oh-my-pi/pi-coding-agent/task/managed/authorization";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { createEndPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/end-plan-phase";
import { judgeServing } from "@oh-my-pi/pi-coding-agent/task/managed/evidence";
import { armManagedRootForSkill } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { cleanupTempDirs, git } from "../helpers/tcodingagen38";
import { authorization, memoryStore, SONNET, setupPhaseRepo } from "./managed-phase-fixture";

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

describe("the root's phase state survives a restart, unconfirmed", () => {
	it("restores the armed flag and bound phase, refuses row work and the phase commit until begin_plan_phase confirms them", async () => {
		const w = await setupPhaseRepo();
		const store = memoryStore();
		const first = w.open(store);
		armManagedRootForSkill(first, "execute-plan");
		const binding = await w.bind(first);
		w.verify(first, binding, [1]);
		w.detach();

		// A restart: a new root over the same transcript reads the journal back.
		const second = w.open(store);
		expect(second.armed).toBe(true);
		expect(second.bindings.get(w.root)?.digest).toBe(binding.digest);
		expect(second.restoreProblem(w.root)).toMatch(/begin_plan_phase/);
		const id = await w.draftId();
		const head = await w.head();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(
			/not confirmed with the routing policy/,
		);
		expect(await w.head()).toBe(head);

		// Confirming the phase restores its coverage from the journal; the commit then consumes it.
		await w.begin(second);
		expect(second.restoreProblem(w.root)).toBeUndefined();
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
		expect(await w.head()).not.toBe(head);
		w.detach();
	});

	it("an ended phase is not restored: disarmed and unbound stay that way after a restart", async () => {
		const w = await setupPhaseRepo();
		const store = memoryStore();
		const first = w.open(store);
		armManagedRootForSkill(first, "execute-plan");
		await w.bind(first);
		first.unbindPhase(w.root);
		first.disarm();
		w.detach();

		const second = w.open(store);
		expect(second.armed).toBe(false);
		expect(second.bindings.size).toBe(0);
		w.detach();
	});
});

describe("/new and session switches move the journal with the transcript", () => {
	it("never carries session A's state, attempts or intents into session B's file", async () => {
		const w = await setupPhaseRepo();
		const storeA = memoryStore("session-a");
		const managed = w.open(storeA);
		armManagedRootForSkill(managed, "execute-plan");
		const binding = await w.bind(managed);
		const live = managed.journal.beginAttempt({
			binding,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization({ rows: [1] }),
		});
		const entriesOfA = storeA.entries.length;

		// The store moves to session B before the root re-attaches: A's late settlement writes nowhere.
		storeA.sessionId = "session-b";
		managed.journal.settle(live.id, { state: "failed" });
		expect(storeA.entries).toHaveLength(entriesOfA);

		const storeB = memoryStore("session-b");
		managed.attachSession(storeB);
		expect(managed.armed).toBe(false);
		expect(managed.bindings.size).toBe(0);
		expect(managed.journal.attempt(live.id)).toBeUndefined();
		// Late frames of A's children change nothing in B, and know they are foreign.
		expect(managed.journal.settle(live.id, { state: "verified" })).toMatchObject({ applied: false, known: false });
		expect(managed.journal.attemptRevoked(live.id)).toBe(false);
		expect(storeB.entries).toHaveLength(0);

		// B's own state persists to B only.
		await w.bind(managed);
		expect(storeB.entries.length).toBeGreaterThan(0);
		expect(storeA.entries).toHaveLength(entriesOfA);
		w.detach();
	});
});

describe("begin_plan_phase merges the policy's generation and held rows (C2)", () => {
	const held = (ordinal: number, state: string, generation = 1) => ({
		ordinal,
		generation,
		hold: `h${ordinal}`,
		state,
	});

	it("pauses rows the policy holds live for a worker nothing here owns, until a rebind abandons them", async () => {
		const w = await setupPhaseRepo({ rows: 3 });
		await w.setConfig({
			generation: 1,
			held: [held(1, "live"), held(2, "spent"), held(3, "released")],
			rebound: {
				binding: { path: "README/Plans/079-x.md", phase: 3, rows: 3, digest: "digest-1" },
				generation: 2,
				held: [held(1, "abandoned"), held(2, "spent"), held(3, "released")],
			},
		});
		const managed = w.open(memoryStore());
		const result = await w.begin(managed);
		const text = (result.content[0] as { text: string }).text;
		const binding = managed.bindings.get(w.root)!;
		expect(binding.generation).toBe(1);
		// A live hold with no attempt here pauses the phase with the remedy; a spent one counts as claimed.
		expect(text).toMatch(/Paused:.*row 1.*held live.*begin_plan_phase with rebind/);
		expect(managed.pauseReason(binding, [1])).toMatch(/rebind/);
		expect(managed.pauseReason(binding, [3])).toBeUndefined();
		expect(managed.unclaimedRows(binding)).toEqual([3]);

		await w.begin(managed, { rebind: true });
		const ops = await w.policyOps();
		expect(ops.filter(op => op.op === "phase").map(op => op.rebind)).toEqual([undefined, true]);
		const rebound = managed.bindings.get(w.root)!;
		expect(rebound.generation).toBe(2);
		expect(managed.pauseReason(rebound, [1])).toBeUndefined();
		// The abandoned row is claimable again; the spent one stays counted.
		expect(managed.unclaimedRows(rebound)).toEqual([1, 3]);
		w.detach();
	});

	it("a rebind ends this process's own running attempt of the old worker, so it sends nothing more", async () => {
		const w = await setupPhaseRepo();
		const managed = w.open(memoryStore());
		const binding = await w.bind(managed);
		const live = managed.journal.beginAttempt({
			binding,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization({ rows: [1] }),
		});
		expect(managed.journal.attemptRevoked(live.id)).toBe(false);
		await w.setConfig({
			rebound: {
				binding: { path: "README/Plans/079-x.md", phase: 3, rows: 1, digest: "digest-1" },
				generation: 2,
				held: [],
			},
		});
		await w.begin(managed, { rebind: true });
		expect(managed.journal.attemptRevoked(live.id)).toBe(true);
		expect(managed.unclaimedRows(managed.bindings.get(w.root)!)).toEqual([1]);
		w.detach();
	});

	it("refuses a malformed held list instead of trusting it", async () => {
		const w = await setupPhaseRepo();
		await w.setConfig({ held: [{ ordinal: 0, generation: 1, hold: "h", state: "live" }] });
		await expect(w.begin(w.open(memoryStore()))).rejects.toThrow(/malformed held rows/);
		w.detach();
	});

	it("a commit after another session rebound the phase is refused as stale", async () => {
		const w = await setupPhaseRepo();
		const managed = w.open(memoryStore());
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		await w.setConfig({ generation: 2 });
		const id = await w.draftId();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(
			/rebound to generation 2/,
		);
		w.detach();
	});
});

describe("a phase commit is gated by the worktree it lands in", () => {
	it("gates a commit made from a subdirectory of the bound worktree, armed or not", async () => {
		const w = await setupPhaseRepo();
		const managed = w.open(memoryStore());
		await w.bind(managed);
		// The root is not armed, and the session works from a subdirectory: the bound phase still gates it.
		await Bun.write(path.join(w.root, "sub", "keep.txt"), "x\n");
		const nested = createCommitPrelude({ ...w.session, cwd: path.join(w.root, "sub") });
		const draft = await nested.invoke({ action: "draft" }, { session: w.session, toolCallId: "d" } as never);
		const head = await w.head();
		await expect(
			nested.invoke({ action: "commit", draft: (draft.details as { id: string }).id, subject: "feat: phase 3" }, {
				session: { ...w.session, cwd: path.join(w.root, "sub") },
				toolCallId: "c",
			} as never),
		).rejects.toThrow(/row 1/);
		expect(await w.head()).toBe(head);
		expect(await git(w.root, ["status", "--porcelain"])).toContain("sub/");
		w.detach();
	});
});

describe("the send gate stops a child whose attempt the phase ended", () => {
	it("refuses the request once end_plan_phase revoked the attempt, whatever the child was about to send", async () => {
		const w = await setupPhaseRepo();
		const managed = w.open(memoryStore());
		const binding = await w.bind(managed);
		const attempt = managed.journal.beginAttempt({
			binding,
			rows: [1],
			call: "c1",
			item: "0",
			authorization: authorization({ rows: [1] }),
		});
		const gate = new ManagedSessionGate(
			authorization({ rows: [1], journalAttempt: attempt.id }),
			Settings.isolated({}),
			managed.journal,
		);
		const sent = { id: "claude-sonnet-5-5", provider: "anthropic", api: "anthropic-messages" } as never;
		// Before the phase ends the gate judges the route as usual (here: a level the model cannot take).
		expect(() => gate.checkRequest(sent, { reasoning: "medium" })).not.toThrow(/ended/);
		await createEndPlanPhaseTool(managed).execute("end", {}, undefined, {} as never);
		expect(() => gate.checkRequest(sent, { reasoning: "medium" })).toThrow(/plan phase .* ended/);
		w.detach();
	});
});

describe("pool evidence", () => {
	const served = { route: SONNET, level: "medium", isFallback: false };
	const verdict = (pool: string | null, servedPool: string | null | undefined) =>
		judgeServing(authorization({ pool }), {
			exitCode: 0,
			aborted: false,
			error: undefined,
			managedEvidence: {
				sessionId: "child",
				served: { ...served, ...(servedPool === undefined ? {} : { pool: servedPool }) },
			},
		});

	it("a scheduled pool must be the pool that served, and the reason never names a pool key", () => {
		expect(verdict("pool-a", "pool-a").state).toBe("verified");
		const other = verdict("pool-a", "pool-b");
		expect(other.state).toBe("unverified");
		expect(JSON.stringify(other)).not.toMatch(/pool-[ab]/);
		// No stored login is recorded for the request: nothing proves the scheduled subscription.
		expect(verdict("pool-a", undefined).state).toBe("unverified");
		expect(verdict("pool-a", null).state).toBe("unverified");
		// An unproven schedule (null) is not contradicted by whatever login served.
		expect(verdict(null, "pool-b").state).toBe("verified");
		expect(verdict(null, undefined).state).toBe("verified");
	});

	it("the gate records the pool of the credential each request actually resolved, preferring an unexpected one", async () => {
		const gate = new ManagedSessionGate(authorization({ pool: "pool-a" }), Settings.isolated({}));
		const model = { provider: "anthropic" } as never;
		expect(gate.servedPool()).toBeUndefined();
		const resolve = async (credentialId?: number) => {
			const tracked = gate.trackCredentials(
				() => async () => ({ apiKey: "k", ...(credentialId === undefined ? {} : { credentialId }) }),
				(_provider, id) => (id === 1 ? "pool-a" : id === 2 ? "pool-b" : null),
			);
			const key = await tracked(model);
			if (typeof key !== "function") throw new Error("expected a resolver");
			await key({ lastChance: false, error: undefined });
		};
		// A static or runtime key names no stored login.
		await resolve();
		expect(gate.servedPool()).toBeUndefined();
		await resolve(1);
		expect(gate.servedPool()).toBe("pool-a");
		// One request on another subscription is what the evidence reports.
		await resolve(2);
		await resolve(1);
		expect(gate.servedPool()).toBe("pool-b");
	});
});
