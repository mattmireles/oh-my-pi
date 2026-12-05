import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createShardHome,
	type Frame,
	type MockModel,
	ShardClient,
	type ShardHome,
	startMockModel,
} from "./helpers/shard-harness";

/**
 * The shard's safety property: one engine process hosts several sessions and none of them sees, changes or
 * ends another's state. Every test drives a real engine process (`--mode rpc-shard`, strict guards on)
 * through the wire contract, with a scripted model.
 */

setDefaultTimeout(120_000);

const EXTENSION = path.resolve(import.meta.dir, "fixtures", "shard-ext.ts");

interface ToolResult {
	toolName: string;
	text: string;
	isError: boolean;
}

function toolResults(frames: Frame[]): ToolResult[] {
	return frames
		.filter(frame => frame.type === "tool_execution_end")
		.map(frame => {
			const result = frame.result as { content?: { type: string; text?: string }[] } | undefined;
			return {
				toolName: String(frame.toolName),
				text: (result?.content ?? []).map(part => part.text ?? "").join(""),
				isError: frame.isError === true,
			};
		});
}

/** The `data` payload of a response, typed by the test that knows which command it answers. */
function dataOf<T>(response: Frame): T {
	return response.data as T;
}

/** The first selectable value of a `select` request. */
function selectableValue(request: Frame): string {
	const options = Array.isArray(request.options) ? request.options : [];
	const first = options[0];
	if (typeof first === "string") return first;
	if (typeof first === "object" && first !== null && "value" in first && typeof first.value === "string") return first.value;
	return "Allow once";
}

function mkdir(root: string, name: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

interface SessionState {
	model: { id: string };
	sessionId: string;
	sessionFile: string;
	autoCompactionEnabled: boolean;
	ambientKeysBlocked: boolean;
	systemPrompt: string[];
}

async function state(client: ShardClient, session: string): Promise<SessionState> {
	const response = await client.command(session, { type: "get_state" });
	expect(response.success).toBe(true);
	return dataOf<SessionState>(response);
}

describe("rpc-shard: two sessions in one engine", () => {
	let model: MockModel;
	let home: ShardHome;
	let client: ShardClient;
	let cwdA: string;
	let cwdB: string;

	beforeAll(async () => {
		model = startMockModel();
		home = createShardHome(model.url);
		cwdA = mkdir(home.root, "work-a");
		cwdB = mkdir(home.root, "work-b");
		// Project files each session must see alone: context file, rule and skill.
		fs.writeFileSync(path.join(cwdA, "AGENTS.md"), "Token ALPHA-CONTEXT-TOKEN governs this project.\n");
		fs.writeFileSync(path.join(cwdB, "AGENTS.md"), "Token BRAVO-CONTEXT-TOKEN governs this project.\n");
		for (const [dir, tag] of [
			[cwdA, "alpha"],
			[cwdB, "bravo"],
		] as const) {
			fs.mkdirSync(path.join(dir, ".omp", "skills", `${tag}-skill`), { recursive: true });
			fs.writeFileSync(
				path.join(dir, ".omp", "skills", `${tag}-skill`, "SKILL.md"),
				`---\nname: ${tag}-skill\ndescription: Skill that exists only in the ${tag} project.\n---\nUse ${tag}.\n`,
			);
			fs.mkdirSync(path.join(dir, ".omp", "rules"), { recursive: true });
			fs.writeFileSync(
				path.join(dir, ".omp", "rules", `${tag}-rule.md`),
				`---\ndescription: Rule of the ${tag} project\nalwaysApply: true\n---\nRULE-${tag.toUpperCase()}-TEXT always applies here.\n`,
			);
		}
		client = new ShardClient(home, { extraArgs: ["-e", EXTENSION] });
		const ready = await client.ready();
		expect(ready.maxSessions).toBe(8);
		expect(ready.shardProtocolVersion).toBe(1);
		const opened = await Promise.all([
			client.open("a", {
				cwd: cwdA,
				env: { SHARD_PROBE: "probe-a", ONLY_IN_A: "yes" },
				model: { provider: "mock", modelId: "mock-1" },
				approvalMode: "yolo",
				settings: { "compaction.enabled": false },
			}),
			client.open("b", {
				cwd: cwdB,
				env: { SHARD_PROBE: "probe-b" },
				model: { provider: "mock", modelId: "mock-2" },
				approvalMode: "yolo",
				settings: { "compaction.enabled": true },
			}),
		]);
		for (const response of opened) expect(response.success).toBe(true);
	}, 120_000);

	afterAll(async () => {
		await client?.stop();
		model?.stop();
		home?.cleanup();
	});

	test("every frame of a session carries its id and nothing else about the frame changes", async () => {
		const frames = client.frames;
		expect(frames.length).toBeGreaterThan(2);
		for (const frame of frames) {
			if (frame.type === "shard_ready" || frame.type === "shard_error") continue;
			expect(typeof frame.session).toBe("string");
		}
		const readyA = client.framesOf("a").find(frame => frame.type === "ready");
		expect(readyA?.protocolVersion).toBe(1);
		expect(readyA?.maxFrameBytes).toBe(1024 * 1024 - 128);
		expect(readyA?.capabilities).toEqual({ durableMessageIds: true, pendingInteractions: true });
	});

	test("get_state reports each session's own model, cwd, transcript and settings", async () => {
		const [stateA, stateB] = await Promise.all([state(client, "a"), state(client, "b")]);
		expect(stateA.model.id).toBe("mock-1");
		expect(stateB.model.id).toBe("mock-2");
		expect(stateA.sessionId).not.toBe(stateB.sessionId);
		expect(stateA.sessionFile).toContain(path.basename(cwdA));
		expect(stateB.sessionFile).toContain(path.basename(cwdB));
		expect(stateA.autoCompactionEnabled).toBe(false);
		expect(stateB.autoCompactionEnabled).toBe(true);
		// Process-wide settings answer for the engine, never for the last session opened.
		expect(stateA.ambientKeysBlocked).toBe(true);
	});

	test("context files, rules and skills come from each session's own project only", async () => {
		const [stateA, stateB] = await Promise.all([state(client, "a"), state(client, "b")]);
		const promptA = stateA.systemPrompt.join("\n");
		const promptB = stateB.systemPrompt.join("\n");
		expect(promptA).toContain("ALPHA-CONTEXT-TOKEN");
		expect(promptA).not.toContain("BRAVO-CONTEXT-TOKEN");
		expect(promptB).toContain("BRAVO-CONTEXT-TOKEN");
		expect(promptB).not.toContain("ALPHA-CONTEXT-TOKEN");
		expect(promptA).toContain("RULE-ALPHA-TEXT");
		expect(promptA).not.toContain("RULE-BRAVO-TEXT");
		expect(promptB).toContain("RULE-BRAVO-TEXT");
		expect(promptB).not.toContain("RULE-ALPHA-TEXT");
		expect(promptA).toContain("alpha-skill");
		expect(promptA).not.toContain("bravo-skill");
		expect(promptB).toContain("bravo-skill");
		expect(promptB).not.toContain("alpha-skill");
		const commandsA = dataOf<{ commands: { name: string }[] }>(await client.command("a", { type: "get_available_commands" }));
		const commandsB = dataOf<{ commands: { name: string }[] }>(await client.command("b", { type: "get_available_commands" }));
		const namesA = commandsA.commands.map(command => command.name).join(" ");
		const namesB = commandsB.commands.map(command => command.name).join(" ");
		expect(namesA).toContain("alpha-skill");
		expect(namesA).not.toContain("bravo-skill");
		expect(namesB).toContain("bravo-skill");
		expect(namesB).not.toContain("alpha-skill");
	});

	test("a file written by bash in A's cwd is invisible from B's cwd", async () => {
		const write = await client.command("a", { type: "bash", command: "printf from-a > marker.txt && pwd" });
		expect(write.success).toBe(true);
		const readA = await client.command("a", { type: "bash", command: "cat marker.txt" });
		expect(dataOf<{ output: string }>(readA).output).toBe("from-a");
		const readB = await client.command("b", { type: "bash", command: "cat marker.txt; echo done" });
		const outputB = dataOf<{ output: string }>(readB).output;
		expect(outputB).not.toContain("from-a");
		expect(outputB).toContain("No such file");
		expect(fs.existsSync(path.join(cwdA, "marker.txt"))).toBe(true);
		expect(fs.existsSync(path.join(cwdB, "marker.txt"))).toBe(false);
		const pwdB = await client.command("b", { type: "bash", command: "pwd" });
		expect(fs.realpathSync(dataOf<{ output: string }>(pwdB).output.trim())).toBe(fs.realpathSync(cwdB));
	});

	test("tools see their own session's cwd and environment, in bash and in extension tools", async () => {
		const [envA, envB] = await Promise.all([
			client.command("a", { type: "bash", command: 'echo "[$SHARD_PROBE][$ONLY_IN_A]"' }),
			client.command("b", { type: "bash", command: 'echo "[$SHARD_PROBE][$ONLY_IN_A]"' }),
		]);
		expect(dataOf<{ output: string }>(envA).output.trim()).toBe("[probe-a][yes]");
		expect(dataOf<{ output: string }>(envB).output.trim()).toBe("[probe-b][]");
		const [framesA, framesB] = await Promise.all([
			client.prompt("a", "CALL shard_probe {}"),
			client.prompt("b", "CALL shard_probe {}"),
		]);
		const probeA = JSON.parse(toolResults(framesA).find(result => result.toolName === "shard_probe")!.text);
		const probeB = JSON.parse(toolResults(framesB).find(result => result.toolName === "shard_probe")!.text);
		expect(fs.realpathSync(probeA.cwd)).toBe(fs.realpathSync(cwdA));
		expect(fs.realpathSync(probeB.cwd)).toBe(fs.realpathSync(cwdB));
		// The shard's own process environment holds neither session's variables.
		expect(probeA.probe).toBeNull();
		expect(probeB.probe).toBeNull();
	});

	test("JS eval state set in A is not visible in B", async () => {
		const framesA = await client.prompt(
			"a",
			`CALL eval ${JSON.stringify({ language: "js", code: "globalThis.shardCounter = 41; console.log('set', globalThis.shardCounter);" })}`,
		);
		const resultA = toolResults(framesA).find(result => result.toolName === "eval");
		expect(resultA?.isError).toBe(false);
		expect(resultA?.text).toContain("set 41");
		const readCode = "console.log('seen', typeof globalThis.shardCounter, globalThis.shardCounter);";
		const framesA2 = await client.prompt("a", `CALL eval ${JSON.stringify({ language: "js", code: readCode })}`);
		expect(toolResults(framesA2).find(result => result.toolName === "eval")?.text).toContain("seen number 41");
		const framesB = await client.prompt("b", `CALL eval ${JSON.stringify({ language: "js", code: readCode })}`);
		const resultB = toolResults(framesB).find(result => result.toolName === "eval");
		expect(resultB?.text).toContain("seen undefined undefined");
	}, 90_000);

	test("approvals asked in C never answer B, and B's answers never reach C", async () => {
		// C runs always-ask: its bash tool call prompts. A and B (yolo) must neither see nor answer the prompt.
		const opened = await client.open("c", { cwd: mkdir(home.root, "work-c"), approvalMode: "always-ask" });
		expect(opened.success).toBe(true);
		const before = client.frames.length;
		const isApprovalOf = (frame: Frame, session: string): boolean =>
			frame.session === session &&
			frame.type === "extension_ui_request" &&
			(frame.method === "select" || frame.method === "confirm") &&
			client.frames.indexOf(frame) >= before;
		const promptC = await client.command("c", { type: "prompt", message: 'CALL bash {"command":"echo approved-in-c"}' });
		expect(promptC.success).toBe(true);
		const request = await client.waitFor(frame => isApprovalOf(frame, "c"), 30_000, "approval request of c");
		const pendingB = dataOf<{ requests: unknown[] }>(await client.command("b", { type: "get_pending_interactions" }));
		expect(pendingB.requests).toEqual([]);
		const pendingC = dataOf<{ requests: { id: string }[] }>(await client.command("c", { type: "get_pending_interactions" }));
		expect(pendingC.requests.map(item => item.id)).toContain(request.id as string);
		// An answer addressed to B carries C's request id: B has no such request and C's stays pending.
		client.send({ type: "extension_ui_response", session: "b", id: request.id, confirmed: true, value: selectableValue(request) });
		const stillPending = dataOf<{ requests: { id: string }[] }>(await client.command("c", { type: "get_pending_interactions" }));
		expect(stillPending.requests.map(item => item.id)).toContain(request.id as string);
		expect(client.framesOf("c").some(frame => frame.type === "tool_execution_end" && client.frames.indexOf(frame) >= before)).toBe(false);
		// B's own turn runs to its end meanwhile, unprompted.
		const framesB = await client.prompt("b", 'CALL bash {"command":"echo yolo-in-b"}');
		expect(toolResults(framesB).find(result => result.toolName === "bash")?.text).toContain("yolo-in-b");
		expect(client.framesOf("b").some(frame => isApprovalOf(frame, "b"))).toBe(false);
		// Answering through C resolves C's own request.
		const answer = request.method === "select" ? { value: selectableValue(request) } : { confirmed: true };
		client.send({ type: "extension_ui_response", session: "c", id: request.id, ...answer });
		await client.waitFor(
			frame => frame.session === "c" && frame.type === "agent_end" && frame.willContinue !== true && client.frames.indexOf(frame) >= before,
			30_000,
			"agent_end of c after approval",
		);
		const resultsC = toolResults(client.framesOf("c").filter(frame => client.frames.indexOf(frame) >= before));
		expect(resultsC.some(result => result.text.includes("approved-in-c"))).toBe(true);
		expect((await client.request({ type: "shard_close", session: "c" })).success).toBe(true);
	}, 120_000);

	test("two sessions spawn a subagent with the same name without colliding in a registry", async () => {
		const task = 'CALL task {"agent":"task","task":"do a thing","solutionSpace":"one fix","name":"Twin"}';
		const [framesA, framesB] = await Promise.all([client.prompt("a", task), client.prompt("b", task)]);
		for (const frames of [framesA, framesB]) {
			const result = toolResults(frames).find(item => item.toolName === "task");
			expect(result?.isError).toBe(false);
			expect(result?.text).toContain("Spawned agent `Twin`");
		}
	});

	test("a tool that throws, calls process.exit or raises an uncaught exception costs only its own session", async () => {
		const thrown = toolResults(await client.prompt("a", "CALL shard_throw {}"));
		expect(thrown.find(result => result.toolName === "shard_throw")?.isError).toBe(true);
		const exited = toolResults(await client.prompt("a", "CALL shard_exit {}"));
		expect(exited.find(result => result.toolName === "shard_exit")?.text).toContain("ShardProcessExitError");
		expect((await state(client, "b")).model.id).toBe("mock-2");
		// An uncaught exception from a timer A's tool started ends A and leaves B and the engine running.
		const boom = client.command("a", { type: "prompt", message: "CALL shard_boom {}" });
		await boom.catch(() => {});
		const ended = await client.waitFor(
			frame => frame.type === "shard_session_ended" && frame.session === "a",
			30_000,
			"shard_session_ended of a",
		);
		expect(ended.reason).toBe("fault");
		expect(String(ended.error)).toContain("shard-boom");
		expect(client.proc.killed).toBe(false);
		expect((await state(client, "b")).model.id).toBe("mock-2");
		const framesB = await client.prompt("b", "SAY still here");
		expect(framesB.some(frame => frame.type === "agent_end")).toBe(true);
		const lateA = await client.command("a", { type: "get_state" });
		expect(lateA.success).toBe(false);
		expect(lateA.code).toBe("unknown_session");
		// A's slot is free again.
		const reopened = await client.open("a", { cwd: cwdA, model: { provider: "mock", modelId: "mock-1" } });
		expect(reopened.success).toBe(true);
	}, 120_000);

	test("stopping B leaves A's background job running and A answering", async () => {
		const started = await client.prompt(
			"a",
			'CALL bash {"command":"sleep 25; echo job-finished","async":true}',
		);
		expect(toolResults(started).some(result => result.toolName === "bash" && !result.isError)).toBe(true);
		const workBefore = dataOf<{ busy: boolean; jobs: number }>(await client.command("a", { type: "get_background_work" }));
		expect(workBefore.jobs).toBeGreaterThan(0);
		const closed = await client.request({ type: "shard_close", session: "b" });
		expect(closed.success).toBe(true);
		const ended = client.frames.find(frame => frame.type === "shard_session_ended" && frame.session === "b");
		expect(ended?.reason).toBe("closed");
		const workAfter = dataOf<{ busy: boolean; jobs: number }>(await client.command("a", { type: "get_background_work" }));
		expect(workAfter.jobs).toBe(workBefore.jobs);
		expect(workAfter.busy).toBe(true);
		const turn = await client.prompt("a", "SAY a still answers");
		expect(turn.some(frame => frame.type === "agent_end")).toBe(true);
		// B is gone for good: its id is unknown until reopened.
		const lateB = await client.command("b", { type: "get_state" });
		expect(lateB.code).toBe("unknown_session");
		const status = dataOf<{ sessions: { session: string }[]; projectDirFallbacks: number }>(await client.request({ type: "shard_status" }));
		expect(status.sessions.map(entry => entry.session)).toEqual(["a"]);
		expect(status.projectDirFallbacks).toBe(0);
	}, 120_000);
});

describe("rpc-shard: capacity and containment", () => {
	let model: MockModel;
	let home: ShardHome;

	beforeAll(() => {
		model = startMockModel();
		home = createShardHome(model.url);
	});

	afterAll(() => {
		model.stop();
		home.cleanup();
	});

	test("the 9th session is refused with shard_full and a freed slot is usable again", async () => {
		const client = new ShardClient(home);
		try {
			await client.ready();
			const opened: Frame[] = [];
			for (let index = 0; index < 8; index++) {
				opened.push(await client.open(`s${index}`, { cwd: mkdir(home.root, `cap-${index}`) }));
			}
			expect(opened.every(response => response.success === true)).toBe(true);
			const ninth = await client.request({ type: "shard_open", session: "s8", cwd: mkdir(home.root, "cap-8") });
			expect(ninth.success).toBe(false);
			expect(ninth.code).toBe("shard_full");
			expect(ninth.data).toEqual({ maxSessions: 8, open: 8 });
			const duplicate = await client.request({ type: "shard_open", session: "s3", cwd: mkdir(home.root, "cap-3") });
			expect(duplicate.code).toBe("session_exists");
			const badId = await client.request({ type: "shard_open", session: "has space", cwd: home.root });
			expect(badId.code).toBe("invalid_session_id");
			const badCwd = await client.request({ type: "shard_open", session: "x", cwd: "relative/dir" });
			expect(badCwd.code).toBe("invalid_spec");
			expect((await client.request({ type: "shard_close", session: "s0" })).success).toBe(true);
			// A failed open gives its slot back.
			const missingCwd = await client.request({ type: "shard_open", session: "x", cwd: path.join(home.root, "missing") });
			expect(missingCwd.code).toBe("open_failed");
			const reopened = await client.open("s8", { cwd: mkdir(home.root, "cap-8") });
			expect(reopened.success).toBe(true);
			// Every other session still answers.
			for (const id of ["s1", "s7", "s8"]) expect((await client.command(id, { type: "get_state" })).success).toBe(true);
			const noSession = await client.request({ type: "get_state" });
			expect(noSession.code).toBe("missing_session");
		} finally {
			await client.stop();
		}
	}, 180_000);

	test("SIGKILL of the shard ends every session; a fresh shard reopens each from its transcript", async () => {
		const first = new ShardClient(home);
		const cwds = ["kill-a", "kill-b", "kill-c"].map(name => mkdir(home.root, name));
		const sessionFiles: string[] = [];
		const sessionDirs: string[] = [];
		try {
			await first.ready();
			for (const [index, cwd] of cwds.entries()) {
				const opened = await first.open(`k${index}`, { cwd });
				expect(opened.success).toBe(true);
				const file = dataOf<{ sessionFile: string }>(opened).sessionFile;
				sessionDirs.push(path.dirname(file));
				const text = `remember-${index}`;
				await first.prompt(`k${index}`, `SAY ${text}`);
				const current = await state(first, `k${index}`);
				sessionFiles.push(current.sessionFile);
				// A background job and an unanswered turn state are live when the shard dies.
				await first.prompt(`k${index}`, 'CALL bash {"command":"sleep 60","async":true}');
			}
			first.kill("SIGKILL");
			const code = await first.exited;
			expect(code).not.toBe(0);
		} finally {
			await first.stop().catch(() => {});
		}
		for (const file of sessionFiles) expect(fs.statSync(file).size).toBeGreaterThan(0);
		const second = new ShardClient(home);
		try {
			await second.ready();
			for (const [index, cwd] of cwds.entries()) {
				const opened = await second.open(`k${index}`, { cwd });
				expect(opened.success).toBe(true);
				const resumed = await second.command(`k${index}`, { type: "open_session", sessionDir: sessionDirs[index] });
				expect(resumed.success).toBe(true);
				expect(dataOf<{ resumed: boolean }>(resumed).resumed).toBe(true);
				const messages = dataOf<{ messages: unknown[] }>(await second.command(`k${index}`, { type: "get_messages" }));
				expect(JSON.stringify(messages.messages)).toContain(`remember-${index}`);
				const other = (index + 1) % 3;
				expect(JSON.stringify(messages.messages)).not.toContain(`remember-${other}`);
			}
		} finally {
			await second.stop();
		}
	}, 180_000);
});
