/**
 * A real temp git repository, a session journal and a fake routing policy for the managed phase
 * commit tests. The policy executable answers only `phase` and `settle`, logs every operation, and
 * reads what `phase` answers from a config file the test can rewrite: `binding`, optional
 * `generation`, `held` (amendment C2) and `legacy` (pre-`borg.37` reconciliation), and `rebound`,
 * the answer given when the call carries `rebind`.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBeginPlanPhaseTool } from "@oh-my-pi/pi-coding-agent/task/managed/begin-plan-phase";
import type { JournalStore } from "@oh-my-pi/pi-coding-agent/task/managed/journal";
import { ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import type { ManagedPhaseBinding, ManagedRouteAuthorization } from "@oh-my-pi/pi-coding-agent/task/managed/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { git, initRepo, tempDir } from "../helpers/tcodingagen38";

export const SONNET = "anthropic/claude-sonnet-5-5";
export const PLAN = "README/Plans/079-x.md";

const FAKE_POLICY = `
const fs = require("node:fs");
const [configPath, dir] = process.argv.slice(2);
(async () => {
	const input = JSON.parse(await Bun.stdin.text());
	const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
	fs.appendFileSync(dir + "/ops.jsonl", JSON.stringify(input) + "\\n");
	const reply = value => process.stdout.write(JSON.stringify({ protocol: 1, ...value }));
	if (input.op === "phase") {
		if (input.rebind && config.rebound) return reply(config.rebound);
		return reply({
			binding: config.binding,
			generation: config.generation,
			held: config.held,
			legacy: config.legacy,
		});
	}
	if (input.op === "settle") return reply({ state: input.outcome, changed: true });
	reply({ refused: { reason: "unexpected op " + input.op } });
})();
`;

/** A store like a session manager's custom entries; `failFlush` makes it latch a write failure. */
export interface MemoryStore extends JournalStore {
	entries: unknown[];
	failFlush?: Error;
	sessionId: string;
}

export function memoryStore(sessionId = "session-a"): MemoryStore {
	const store: MemoryStore = {
		entries: [],
		sessionId,
		appendCustomEntry(customType, data) {
			store.entries.push({ type: "custom", customType, data });
			return String(store.entries.length);
		},
		getEntries: () => store.entries,
		getSessionId: () => store.sessionId,
		async flush() {
			if (store.failFlush) throw store.failFlush;
		},
	};
	return store;
}

export function authorization(overrides: Partial<ManagedRouteAuthorization> = {}): ManagedRouteAuthorization {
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

export async function setupPhaseRepo(options: { rows?: number; digest?: string } = {}) {
	const root = await tempDir("omp-managed-phase-");
	const artifacts = await tempDir("omp-managed-phase-artifacts-");
	const policyDir = await tempDir("omp-managed-phase-policy-");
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
	const config: Record<string, unknown> = {
		binding: {
			path: PLAN,
			phase: 3,
			difficulty: "Hard",
			rows: options.rows ?? 1,
			digest: options.digest ?? "digest-1",
		},
	};
	const setConfig = (patch: Record<string, unknown>) =>
		Bun.write(configPath, JSON.stringify(Object.assign(config, patch)));
	await Bun.write(script, FAKE_POLICY);
	await setConfig({});
	await Bun.write(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await fs.chmod(wrapper, 0o755);
	const argv = [wrapper, configPath, policyDir];

	const rootId = "root-gate";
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
	const roots: ManagedRoot[] = [];
	const open = (store: JournalStore) => {
		const managed = new ManagedRoot(argv);
		managed.journal.attach(store);
		managed.attach(() => rootId);
		roots.push(managed);
		return managed;
	};
	const begin = async (managed: ManagedRoot, params: { rebind?: boolean } = {}, cwd = root) =>
		createBeginPlanPhaseTool(managed).execute("bind", { path: PLAN, phase: 3, ...params }, undefined, {
			sessionManager: { getCwd: () => cwd },
		} as never);
	const bind = async (managed: ManagedRoot): Promise<ManagedPhaseBinding> => {
		await begin(managed);
		return managed.bindings.get(root)!;
	};
	const prelude = createCommitPrelude(session);
	const call = (parameters: object, toolCallId = "t") =>
		prelude.invoke(parameters, { session, toolCallId } as never) as Promise<{
			content: Array<{ type: string; text?: string }>;
			details: unknown;
		}>;
	const draftId = async () => ((await call({ action: "draft" })).details as { id: string }).id;
	const git1 = async (...args: string[]) => (await git(root, args)).trim();
	/** Claim `rows` as one verified attempt served on SONNET at medium. */
	const verify = (managed: ManagedRoot, binding: ManagedPhaseBinding, rows: number[]) => {
		const attempt = managed.journal.beginAttempt({
			binding,
			rows,
			call: `call-${rows.join("-")}`,
			item: "0",
			authorization: authorization({ rows, holds: rows.map(row => `h${row}`) }),
		});
		managed.journal.settle(attempt.id, {
			state: "verified",
			served: { route: SONNET, level: "medium", isFallback: false },
			child: `child-${rows.join("-")}`,
		});
		return attempt;
	};
	return {
		root,
		gitDir: path.join(root, ".git"),
		argv,
		policyDir,
		session,
		setConfig,
		open,
		begin,
		bind,
		call,
		draftId,
		head: () => git1("rev-parse", "HEAD"),
		commitCount: async () => Number(await git1("rev-list", "--count", "HEAD")),
		message: (rev = "HEAD") => git(root, ["log", "-1", "--format=%B", rev]),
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
				.map(line => JSON.parse(line) as { op: string } & Record<string, unknown>),
		detach: () => {
			for (const managed of roots.splice(0)) {
				managed.dropLeasesForProcessDeath();
				managed.detach();
			}
		},
	};
}
