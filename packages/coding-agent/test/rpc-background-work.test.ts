import { afterAll, afterEach, beforeEach, describe, expect, it, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	EVAL_HANDLE_CONCURRENCY,
	evalRequestSlots,
	retainCompletionHandle,
} from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { runEvalJudgmentBatch } from "@oh-my-pi/pi-coding-agent/eval/judgment-batch-bridge";
import { executeBash, heldShellProcesses } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { BASH_SESSION_ENV, bashSessionTag } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { WorkPoolRegistry } from "@oh-my-pi/pi-coding-agent/task/workpool";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { listProcessesWithEnvPrefix, processInfo } from "@oh-my-pi/pi-natives";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const AGENT_ID = "Main";
const ZERO = {
	settled: true,
	busy: false,
	jobs: 0,
	childAgents: 0,
	evalHandles: 0,
	services: 0,
	leftoverProcesses: 0,
};

const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => {
	sharedAuthStorage.close();
});

/** Polls real state (a spawn or a settle has no event to await), bounded at ~3s. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(process.platform === "win32")("AgentSession.backgroundWork", () => {
	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let manager: AsyncJobManager;
	let registry: AgentRegistry;
	let sessions: AgentSession[];
	let spawned: number[];
	/** Releases what the case holds open so nothing outlives it. */
	let release: Array<() => void>;

	function createSession(options: { streamDelayMs?: number; toolSession?: ToolSession } = {}): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const mock = createMockModel({
			handler: () => ({ content: ["Done"], ...(options.streamDelayMs ? { delayMs: options.streamDelayMs } : {}) }),
		});
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: sharedModelRegistry,
			agentId: AGENT_ID,
			agentRegistry: registry,
			asyncJobManager: manager,
			evalToolSession: options.toolSession,
		});
		sessions.push(session);
		return session;
	}

	/** A running job that stays so until the case ends. */
	function holdJob(ownerId = AGENT_ID): string {
		const hold = Promise.withResolvers<string>();
		release.push(() => hold.resolve("released"));
		return manager.register("bash", "held job", async () => hold.promise, { ownerId });
	}

	function registerChild(id: string, parentId = AGENT_ID, running = true): void {
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId,
			session: { runStartedAt: running ? Date.now() : undefined } as never,
			sessionFile: null,
			status: "running",
		});
	}

	/** A tool session the eval handle registries key on; the agent id is what they read. */
	function evalSession(ownerId = AGENT_ID): ToolSession {
		return {
			cwd: tempDir.path(),
			settings: Settings.isolated({}),
			getAgentId: () => ownerId,
			asyncJobManager: manager,
			modelRegistry: {},
		} as unknown as ToolSession;
	}

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-background-work-");
		sessionManager = SessionManager.inMemory(tempDir.path());
		manager = new AsyncJobManager({});
		registry = new AgentRegistry();
		sessions = [];
		spawned = [];
		release = [];
		WorkPoolRegistry.resetForTests();
	});

	afterEach(async () => {
		for (const done of release) done();
		await manager.dispose();
		for (const session of sessions) {
			try {
				await session.dispose();
			} catch {}
		}
		vi.restoreAllMocks();
		WorkPoolRegistry.resetForTests();
		const tag = bashSessionTag(sessionManager.getSessionId());
		const tagged = listProcessesWithEnvPrefix(BASH_SESSION_ENV, tag).map(proc => proc.pid);
		for (const pid of [...spawned, ...tagged]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		try {
			await tempDir.remove();
		} catch {}
	});

	it("reports an idle session as settled with every count zero", async () => {
		const session = createSession();

		expect(await session.backgroundWork()).toEqual(ZERO);
	});

	it("counts a running owned job alone, and not another agent's", async () => {
		const session = createSession();
		holdJob();
		holdJob("SomeoneElse");

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, jobs: 1 });
	});

	it("counts a job whose delivery is suppressed", async () => {
		const session = createSession();
		const id = holdJob();
		manager.watchJobs([id]);
		expect(manager.isDeliverySuppressed(id)).toBe(true);

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, jobs: 1 });
	});

	it("counts a settled job whose queued delivery is suppressed", async () => {
		const session = createSession();
		const done = Promise.withResolvers<string>();
		const id = manager.register("bash", "settling", async () => done.promise, { ownerId: AGENT_ID });
		done.resolve("ok");
		await manager.getJob(id)?.promise;
		// The result is queued for delivery; acknowledging it afterwards suppresses it.
		manager.watchJobs([id]);
		// The default view hides the suppressed delivery; the work report does not.
		expect(manager.getDeliveryState({ ownerId: AGENT_ID }).pendingJobIds).toEqual([]);
		expect(manager.getDeliveryState({ ownerId: AGENT_ID, includeSuppressed: true }).pendingJobIds).toEqual([id]);

		expect(await session.backgroundWork()).toMatchObject({ jobs: 1, busy: true });
	});

	it("still counts a job after a user interrupt folds its delivery into context", async () => {
		const session = createSession({ streamDelayMs: 600_000 });
		holdJob();
		const turn = session.prompt("slow").catch(() => {});
		await waitFor(() => session.isStreaming, "the turn to stream");

		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await turn;

		// The interrupt stops every wake, so nothing would resume the run ...
		expect(session.wakeSources).toBeUndefined();
		// ... yet the job still runs.
		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, jobs: 1 });
	}, 30_000);

	it("counts a running child agent alone", async () => {
		const session = createSession();
		registerChild("Child");
		registerChild("Idle", AGENT_ID, false);
		registerChild("Foreign", "OtherParent");

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, childAgents: 1 });
	});

	it("counts a child agent blocked on its parent, which wakeSources leaves out", async () => {
		const session = createSession();
		registerChild("Child");
		registry.awaits.hold("Child", [AGENT_ID], { interruptible: false });
		expect(registry.awaits.blocksOn("Child", AGENT_ID, 0)).toBe(true);
		expect(session.wakeSources).toBeUndefined();

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, childAgents: 1 });
	});

	it("counts a running eval completion handle alone", async () => {
		const session = createSession();
		const running = Promise.withResolvers<{ text: string }>();
		release.push(() => running.resolve({ text: "x" }));
		retainCompletionHandle("cmp", { session: evalSession() } as never, () => running.promise as never);
		retainCompletionHandle("cmp", { session: evalSession("SomeoneElse") } as never, () => running.promise as never);

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, evalHandles: 1 });

		running.resolve({ text: "x" });
		await waitFor(() => true, "tick");
		let settled = false;
		for (let i = 0; i < 100 && !settled; i++) {
			settled = (await session.backgroundWork()).evalHandles === 0;
			if (!settled) await Bun.sleep(10);
		}
		expect(settled).toBe(true);
	});

	it("counts a running judgment batch alone", async () => {
		const session = createSession();
		// Every request slot is taken, so the batch's item stays queued and the batch reports running.
		for (let i = 0; i < EVAL_HANDLE_CONCURRENCY; i++) await evalRequestSlots.acquire();
		let freed = false;
		const freeSlots = (): void => {
			if (freed) return;
			freed = true;
			for (let i = 0; i < EVAL_HANDLE_CONCURRENCY; i++) evalRequestSlots.release();
		};
		release.push(freeSlots);
		const batchSession = { ...evalSession(), asyncJobManager: undefined } as unknown as ToolSession;
		const batch = (await runEvalJudgmentBatch(
			{ op: "create", items: [{ key: "a", state: "x" }], questions: { q: { type: "bool", instructions: "ok?" } } },
			{ session: batchSession },
		)) as { id: string; running: boolean };
		expect(batch.running).toBe(true);

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, evalHandles: 1 });

		await runEvalJudgmentBatch({ op: "close", id: batch.id }, { session: batchSession });
		freeSlots();
		expect((await session.backgroundWork()).evalHandles).toBe(0);
	});

	it("counts an open workpool alone", async () => {
		const session = createSession();
		const pool = WorkPoolRegistry.global().create(evalSession(), {
			name: "pool",
			policy: { agentName: "task" },
		} as never);
		WorkPoolRegistry.global().create(evalSession("SomeoneElse"), {
			name: "other",
			policy: { agentName: "task" },
		} as never);

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, evalHandles: 1 });

		pool.close();
		expect((await session.backgroundWork()).evalHandles).toBe(0);
	});

	it("counts live launch services alone", async () => {
		const toolSession = evalSession();
		const session = createSession({ toolSession });
		const live = vi
			.spyOn(services, "countLiveOwnedServices")
			.mockImplementation(target => (target === toolSession ? 2 : 0));

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, services: 2 });

		live.mockReturnValue(0);
		expect((await session.backgroundWork()).services).toBe(0);
	});

	it("counts a leftover shell process alone", async () => {
		const session = createSession();
		const sessionId = sessionManager.getSessionId();
		await Bun.write(path.join(tempDir.path(), "sleeper.ts"), "await Bun.sleep(300_000);\n");
		const result = await executeBash(
			`sh -c "'${process.execPath}' '${tempDir.path()}/sleeper.ts' leftover >/dev/null 2>&1 &"`,
			{
				cwd: tempDir.path(),
				sessionKey: sessionId,
				env: { [BASH_SESSION_ENV]: bashSessionTag(sessionId) },
				timeout: 10_000,
			},
		);
		expect(result.exitCode).toBe(0);
		const tag = bashSessionTag(sessionId);
		await waitFor(() => {
			const pids = [
				...listProcessesWithEnvPrefix(BASH_SESSION_ENV, tag).map(proc => proc.pid),
				...processInfo(heldShellProcesses(sessionId).map(proc => proc.pid)).map(proc => proc.pid),
			];
			spawned.push(...pids);
			return pids.length > 0;
		}, "the leftover process");

		expect(await session.backgroundWork()).toEqual({ ...ZERO, busy: true, leftoverProcesses: 1 });
	});

	it("is not settled while a turn streams, with no other source held", async () => {
		const session = createSession({ streamDelayMs: 600_000 });
		const turn = session.prompt("slow").catch(() => {});
		await waitFor(() => session.isStreaming, "the turn to stream");

		expect(await session.backgroundWork()).toEqual({ ...ZERO, settled: false, busy: true });

		await session.abort();
		await turn;
	}, 30_000);

	it("mutates no state: repeated reads agree and leave jobs, deliveries and agents untouched", async () => {
		const session = createSession();
		const id = holdJob();
		registerChild("Child");
		const snapshot = () => ({
			jobs: manager.getAllJobs().map(job => [job.id, job.status]),
			delivery: manager.getDeliveryState({ ownerId: AGENT_ID }),
			suppressed: manager.isDeliverySuppressed(id),
			agents: registry.list().map(ref => [ref.id, ref.status]),
			wake: session.wakeSources,
			queued: session.queuedMessageCount,
		});
		const before = snapshot();

		const first = await session.backgroundWork();
		const second = await session.backgroundWork();

		expect(second).toEqual(first);
		expect(snapshot()).toEqual(before);
	});
});

describe("RPC get_background_work", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-background-work-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "fork-rpc-agent.ts"), directory],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		const ownClient = client;
		const ownDirectory = directory;
		await ownClient?.stop();
		await removeWithRetries(ownDirectory);
	});

	test("answers an idle session with every count zero and leaves get_state untouched", async () => {
		await client.start();
		await client.promptAndWait("first");
		const before = await client.getState();

		expect(await client.getBackgroundWork()).toEqual(ZERO);

		const after = await client.getState();
		expect(after).toEqual(before);
		expect(Object.keys(after).filter(key => key.toLowerCase().includes("background"))).toEqual([]);
	}, 30_000);
});
