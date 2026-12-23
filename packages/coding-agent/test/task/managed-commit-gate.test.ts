/**
 * Plan 079 Phase 4 (contract §3): a managed phase commit through the selective commit tool needs
 * verified serving evidence for every row, a matching assignment digest and no live attempt; the engine
 * writes the `Model-Route` trailers; and at most one commit consumes a phase's rows, across races,
 * interruptions and restarts. Every case runs against a real temp git repository. The routing policy is
 * a fake executable that only answers `phase` and `settle`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as apply from "@oh-my-pi/pi-coding-agent/commit/selective/apply";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import type { JournalStore } from "@oh-my-pi/pi-coding-agent/task/managed/journal";
import { armManagedRootForSkill, ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { acquireWorktreeCommitLock, managedCommitLimits } from "@oh-my-pi/pi-coding-agent/task/managed/worktree-lock";
import { ManagedSessionGate } from "@oh-my-pi/pi-coding-agent/task/managed/authorization";
import type { ManagedPhaseBinding, ManagedRouteAuthorization } from "@oh-my-pi/pi-coding-agent/task/managed/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { cleanupTempDirs, git, initRepo, tempDir } from "../helpers/tcodingagen38";

const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
const PLAN = "README/Plans/079-x.md";

const FAKE_POLICY = `
const fs = require("node:fs");
const [configPath, dir] = process.argv.slice(2);
(async () => {
	const input = JSON.parse(await Bun.stdin.text());
	const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
	fs.appendFileSync(dir + "/ops.jsonl", JSON.stringify(input) + "\\n");
	const reply = value => process.stdout.write(JSON.stringify({ protocol: 1, ...value }));
	if (input.op === "phase") return reply({ binding: config.binding });
	if (input.op === "settle") return reply({ state: input.outcome, changed: true });
	reply({ refused: { reason: "unexpected op " + input.op } });
})();
`;

/** Every root a test opened: a root left attached would answer for the next test's session id. */
const liveRoots: ManagedRoot[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const managed of liveRoots.splice(0)) {
		managed.dropLeasesForProcessDeath();
		managed.detach();
	}
	await cleanupTempDirs();
});

/** A journaled store like a session manager's custom entries: survives a simulated restart. */
function memoryStore(): JournalStore & { entries: unknown[] } {
	const entries: unknown[] = [];
	return {
		entries,
		appendCustomEntry(customType, data) {
			entries.push({ type: "custom", customType, data });
			return String(entries.length);
		},
		getEntries: () => entries,
	};
}

function authorization(overrides: Partial<ManagedRouteAuthorization> = {}): ManagedRouteAuthorization {
	return {
		kind: "route",
		offer: "o1",
		root: "root-1",
		cwd: "/w",
		call: "call-1",
		item: "0",
		attempt: 1,
		agent: "task",
		route: SONNET,
		level: "medium",
		pool: null,
		holds: ["h1"],
		...overrides,
	};
}

async function setup(options: { rows?: number; digest?: string } = {}) {
	const root = await tempDir("omp-managed-gate-");
	const artifacts = await tempDir("omp-managed-gate-artifacts-");
	const policyDir = await tempDir("omp-managed-gate-policy-");
	await initRepo(root);
	const journal = ChangeJournal.at(artifacts);
	const at = (file: string) => path.join(root, file);
	const write = async (file: string, after: string) => {
		const before = await Bun.file(at(file))
			.text()
			.catch(() => null);
		await Bun.write(at(file), after);
		journal.recordChange({ agent: "Main", parent: undefined, tool: "edit", path: at(file), before, after });
		await journal.flush();
	};
	await Bun.write(at("a.ts"), "export const a = 1;\n");
	await git(root, ["add", "."]);
	await git(root, ["commit", "-qm", "seed"]);
	await write("a.ts", "export const a = 2;\n");

	const script = path.join(policyDir, "policy.js");
	const configPath = path.join(policyDir, "config.json");
	const wrapper = path.join(policyDir, "borg-policy");
	const setBinding = (digest: string) =>
		Bun.write(
			configPath,
			JSON.stringify({ binding: { path: PLAN, phase: 3, difficulty: "Hard", rows: options.rows ?? 2, digest } }),
		);
	await Bun.write(script, FAKE_POLICY);
	await setBinding(options.digest ?? "digest-1");
	await Bun.write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await fs.chmod(wrapper, 0o755);
	const argv = [wrapper, configPath, policyDir];

	const store = memoryStore();
	const rootId = "root-gate";
	const open = (storeToUse: JournalStore = store) => {
		const managed = new ManagedRoot(argv);
		managed.journal.attach(storeToUse);
		managed.attach(() => rootId);
		return managed;
	};
	const session: ToolSession = {
		cwd: root,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => artifacts,
		getAgentId: () => "Main",
		getSessionId: () => rootId,
		settings: Settings.isolated({}),
	};
	const bind = async (managed: ManagedRoot): Promise<ManagedPhaseBinding> => {
		await createBeginPlanPhaseTool(managed).execute("bind", { path: PLAN, phase: 3 }, undefined, {
			sessionManager: { getCwd: () => root },
		} as never);
		return managed.bindings.get(root)!;
	};
	// One prelude holds the session's drafts; it finds the managed root through the session on every call.
	const prelude = createCommitPrelude(session);
	const call = (parameters: object, toolCallId = "t") =>
		prelude.invoke(parameters, { session, toolCallId } as never) as Promise<{
			content: Array<{ type: string; text?: string }>;
			details: unknown;
		}>;
	const draftId = async () => (await call({ action: "draft" })).details as { id: string };
	const head = async () => (await git(root, ["rev-parse", "HEAD"])).trim();
	const commitCount = async () => Number((await git(root, ["rev-list", "--count", "HEAD"])).trim());
	const message = async (rev = "HEAD") => git(root, ["log", "-1", "--format=%B", rev]);
	/** Claim `rows` as one verified attempt served on `route` at `level`. */
	const verify = (
		managed: ManagedRoot,
		binding: ManagedPhaseBinding,
		rows: number[],
		route = SONNET,
		level: string | undefined = "medium",
	) => {
		const attempt = managed.journal.beginAttempt({
			binding,
			rows,
			call: `call-${rows.join("-")}`,
			item: "0",
			authorization: authorization({ route, level, rows, holds: rows.map(row => `h${row}`) }),
		});
		managed.journal.settle(attempt.id, {
			state: "verified",
			served: { route, level, isFallback: false },
			child: `child-${rows.join("-")}`,
		});
		return attempt;
	};
	const cleanups: ManagedRoot[] = [];
	return {
		root,
		store,
		setBinding,
		open: (storeToUse?: JournalStore) => {
			const managed = open(storeToUse);
			cleanups.push(managed);
			liveRoots.push(managed);
			return managed;
		},
		bind,
		call,
		draftId,
		head,
		commitCount,
		message,
		verify,
		write,
		policyOps: async () =>
			(
				await Bun.file(path.join(policyDir, "ops.jsonl"))
					.text()
					.catch(() => "")
			)
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as { op: string }),
		detach: () => {
			// Simulates the process ending: the kernel drops its commit locks.
			for (const managed of cleanups) {
				managed.dropLeasesForProcessDeath();
				managed.detach();
			}
		},
	};
}

describe("managed phase commit gate", () => {
	it("refuses a phase commit while a row has no verified settlement, and commits nothing", async () => {
		const w = await setup();
		const managed = w.open();
		armManagedRootForSkill(managed, "execute-plan");
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const before = await w.head();
		const { id } = await w.draftId();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/row 2/);
		expect(await w.head()).toBe(before);
		w.detach();
	});

	it("refuses coordinator-only work: a bound phase whose rows were never claimed", async () => {
		const w = await setup();
		const managed = w.open();
		armManagedRootForSkill(managed, "execute-plan");
		await w.bind(managed);
		const before = await w.head();
		const { id } = await w.draftId();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/row 1/);
		expect(await w.head()).toBe(before);
		w.detach();
	});

	it("refuses while an attempt is still active", async () => {
		const w = await setup({ rows: 2 });
		const managed = w.open();
		const binding = await w.bind(managed);
		const first = w.verify(managed, binding, [1]);
		expect(first.generation).toBe(1);
		managed.journal.beginAttempt({
			binding,
			rows: [2],
			call: "call-2",
			item: "0",
			authorization: authorization({ rows: [2], holds: ["h2"] }),
		});
		const before = await w.head();
		const { id } = await w.draftId();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(
			/still running|active/,
		);
		expect(await w.head()).toBe(before);
		w.detach();
	});

	it("refuses a stale digest: the policy re-binds the phase at commit time", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		await w.setBinding("digest-2");
		const before = await w.head();
		const { id } = await w.draftId();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/digest/);
		expect(await w.head()).toBe(before);
		expect((await w.policyOps()).filter(op => op.op === "phase")).toHaveLength(2);
		w.detach();
	});

	it("rejects a caller-authored Model-Route trailer in the subject, body or fixes", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const before = await w.head();
		const { id } = await w.draftId();
		for (const forged of [
			{ body: ["- did the work", "", "Model-Route: claude-fable-5-2 effort=high"] },
			{ body: "model-route : gpt effort=low" },
			{ body: ["  Model-Route: claude-opus-5-5 effort=high"] },
		]) {
			await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3", ...forged })).rejects.toThrow(
				/Model-Route/,
			);
		}
		expect(await w.head()).toBe(before);
		// The forgery refused nothing for good: the same draft still commits with engine trailers.
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
		expect(await w.message()).toContain(`Model-Route: claude-sonnet-5-5 effort=medium`);
		w.detach();
	});

	it("writes one trailer per distinct served route and effort, never hand-authored, and clears the phase", async () => {
		const w = await setup({ rows: 3 });
		const managed = w.open();
		armManagedRootForSkill(managed, "execute-plan");
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1], SONNET, "medium");
		w.verify(managed, binding, [2], OPUS, "xhigh");
		w.verify(managed, binding, [3], SONNET, "medium");
		const { id } = await w.draftId();
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3", body: ["- done"], fixes: [7] });
		const message = await w.message();
		const trailers = message.split("\n").filter(line => line.startsWith("Model-Route:"));
		expect(trailers).toEqual([
			`Model-Route: claude-sonnet-5-5 effort=medium`,
			`Model-Route: claude-opus-5-5 effort=max`,
		]);
		expect(message).toContain("Fixes #7");
		expect(managed.bindings.has(w.root)).toBe(false);
		// The rows are consumed: another commit on this armed root needs a fresh bound phase.
		await w.write("a.ts", "export const a = 3;\n");
		const next = await w.draftId();
		await expect(w.call({ action: "commit", draft: next.id, subject: "feat: more" })).rejects.toThrow(
			/begin_plan_phase/,
		);
		w.detach();
	});

	it("leaves an unrelated selective commit untouched when no phase is bound or the root is unmanaged", async () => {
		const w = await setup();
		const unarmed = w.open();
		const first = await w.draftId();
		await w.call({ action: "commit", draft: first.id, subject: "fix: unrelated" });
		expect(await w.message()).not.toContain("Model-Route");
		expect(unarmed.bindings.size).toBe(0);
		w.detach();
		// No managed root at all: the prelude behaves as stock.
		await w.write("a.ts", "export const a = 4;\n");
		const second = await w.draftId();
		await w.call({ action: "commit", draft: second.id, subject: "fix: stock" });
		expect(await w.message()).not.toContain("Model-Route");
	});

	it("lets at most one of two racing commits consume the phase", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const first = await w.draftId();
		const second = await w.draftId();
		const before = await w.commitCount();
		const results = await Promise.allSettled([
			w.call({ action: "commit", draft: first.id, subject: "feat: racer one" }, "one"),
			w.call({ action: "commit", draft: second.id, subject: "feat: racer two" }, "two"),
		]);
		expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
		expect(await w.commitCount()).toBe(before + 1);
		w.detach();
	});

	it("an interruption after Git wrote, then a restart, never lets a second commit consume the rows", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const { id } = await w.draftId();
		const real = apply.commitSelection;
		const { promise: landedSignal, resolve: landedResolve } = Promise.withResolvers<void>();
		// The process dies after Git succeeded: the commit never returns.
		vi.spyOn(apply, "commitSelection").mockImplementation(async (...args) => {
			await real(...args);
			landedResolve();
			return new Promise<never>(() => {});
		});
		void w.call({ action: "commit", draft: id, subject: "feat: phase 3" }).catch(() => {});
		await landedSignal;
		const landed = await w.head();
		const count = await w.commitCount();
		w.detach();
		vi.restoreAllMocks();

		// Restart: a new root over the same session journal, the phase reopened.
		const restarted = w.open();
		armManagedRootForSkill(restarted, "execute-plan");
		await w.bind(restarted);
		await w.write("a.ts", "export const a = 5;\n");
		const again = await w.draftId();
		await expect(w.call({ action: "commit", draft: again.id, subject: "feat: phase 3 again" })).rejects.toThrow(
			new RegExp(landed.slice(0, 10)),
		);
		expect(await w.commitCount()).toBe(count);
		w.detach();
	});

	it("an interruption whose HEAD cannot be matched to the intent blocks reuse instead of guessing", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const { id } = await w.draftId();
		// The commit never lands, and an unrelated commit (with the same trailer text) moves HEAD meanwhile.
		vi.spyOn(apply, "commitSelection").mockImplementation(async () => {
			await Bun.write(path.join(w.root, "other.txt"), "x\n");
			await git(w.root, ["add", "other.txt"]);
			await git(w.root, ["commit", "-qm", "unrelated\n\nModel-Route: claude-sonnet-5-5 effort=medium"]);
			throw new Error("process interrupted");
		});
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(
			/ambig|cannot be proven/i,
		);
		vi.restoreAllMocks();
		const count = await w.commitCount();
		const again = await w.draftId();
		await expect(w.call({ action: "commit", draft: again.id, subject: "feat: phase 3" })).rejects.toThrow(
			/ambig|cannot be proven/i,
		);
		expect(await w.commitCount()).toBe(count);
		w.detach();
	});

	it("only a proven pre-write failure permits a retry", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		await git(w.root, ["config", "core.hooksPath", ".git/hooks"]);
		const hook = path.join(w.root, ".git", "hooks", "pre-commit");
		await Bun.write(hook, "#!/bin/sh\necho blocked >&2\nexit 1\n");
		await fs.chmod(hook, 0o755);
		const before = await w.head();
		const { id } = await w.draftId();
		await expect(w.call({ action: "commit", draft: id, subject: "feat: phase 3" })).rejects.toThrow(/blocked/);
		expect(await w.head()).toBe(before);
		await fs.rm(hook);
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
		expect(await w.head()).not.toBe(before);
		expect(await w.message()).toContain("Model-Route: claude-sonnet-5-5 effort=medium");
		w.detach();
	});

	it("a second root with its own journal cannot consume a phase another root already committed", async () => {
		const w = await setup({ rows: 1 });
		const first = w.open();
		const firstBinding = await w.bind(first);
		w.verify(first, firstBinding, [1]);
		const { id } = await w.draftId();
		await w.call({ action: "commit", draft: id, subject: "feat: phase 3" });
		const landed = await w.head();
		const count = await w.commitCount();
		first.detach();

		// Another session over the same worktree: its journal never saw the first commit.
		const second = w.open(memoryStore());
		const secondBinding = await w.bind(second);
		w.verify(second, secondBinding, [1]);
		await w.write("a.ts", "export const a = 9;\n");
		const again = await w.draftId();
		await expect(w.call({ action: "commit", draft: again.id, subject: "feat: phase 3 again" })).rejects.toThrow(
			new RegExp(landed.slice(0, 10)),
		);
		expect(await w.commitCount()).toBe(count);
		w.detach();
	});

	it("detaching a root never releases the commit lock an in-flight commit holds", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const gitDir = path.join(w.root, ".git");
		const lease = await acquireWorktreeCommitLock(gitDir);
		const release = managed.holdLease(lease);
		managed.detach();
		const saved = { ...managedCommitLimits };
		managedCommitLimits.lockRetries = 2;
		managedCommitLimits.lockRetryDelayMs = 10;
		try {
			await expect(acquireWorktreeCommitLock(gitDir)).rejects.toThrow(/commit lock/);
		} finally {
			Object.assign(managedCommitLimits, saved);
			release();
		}
		const after = await acquireWorktreeCommitLock(gitDir);
		after.release();
		w.detach();
	});

	it("a historical attempt of a row never hides a live hold another worker owns", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		// This journal once ran row 1 (hold h1); the policy now reports a different, live hold for it.
		w.verify(managed, binding, [1]);
		managed.bindPhase(binding, [{ ordinal: 1, generation: 1, hold: "h-foreign", state: "live" }]);
		expect(managed.rowsHeldElsewhere(binding)).toEqual([1]);
		w.detach();
	});

	it("served-pool evidence starts fresh with each authorized turn", async () => {
		const grant = authorization({ pool: "pool-a" });
		const gate = new ManagedSessionGate(grant, Settings.isolated({}));
		const resolver = async () => ({ apiKey: "k", credentialId: 2 });
		const getKey = gate.trackCredentials(
			async () => resolver as never,
			(_provider, credentialId) => (credentialId === 2 ? "pool-b" : "pool-a"),
		);
		const key = await getKey({ provider: "anthropic", id: "claude-sonnet-5-5" } as never);
		if (typeof key === "function") await (key as (ctx: unknown) => Promise<unknown>)({});
		expect(gate.servedPool()).toBe("pool-b");
		gate.reauthorize(grant);
		expect(gate.servedPool()).toBeUndefined();
	});

	it("rejects carriage-return spoofed Model-Route trailers on phase commits", async () => {
		const w = await setup({ rows: 1 });
		const managed = w.open();
		const binding = await w.bind(managed);
		w.verify(managed, binding, [1]);
		const before = await w.head();
		const { id } = await w.draftId();
		await expect(
			w.call({ action: "commit", draft: id, subject: "feat: phase 3", body: "summary\rModel-Route: fake effort=low" }),
		).rejects.toThrow(/Model-Route/);
		expect(await w.head()).toBe(before);
		w.detach();
	});
});
