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
	isSettled: boolean;
	systemPrompt: string[];
	dumpTools: { name: string }[];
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
		expect(ready.shardProtocol).toBe(4);
		expect(ready.generation).toBeNull();
		expect(ready.refusedCommands).toEqual(expect.arrayContaining(["login", "logout", "live_start", "dictation_start"]));
		expect(ready.disabledFeatures).toEqual(["stt.enabled"]);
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
		expect(readyA?.capabilities).toMatchObject({
			durableMessageIds: true,
			pendingInteractions: true,
			inputCancellation: true,
		});
	});

	test("a session's streamed text reaches the host as text deltas", async () => {
		const reply = "streamed through the shard in several chunks";
		const frames = await client.prompt("a", `SAY ${reply}`);
		const deltas = frames
			.filter(frame => frame.type === "message_update")
			.map(frame => frame.assistantMessageEvent as { type?: string; delta?: string } | undefined)
			.filter(event => event?.type === "text_delta");
		expect(deltas.length).toBeGreaterThan(1);
		expect(deltas.map(event => event?.delta).join("")).toBe(reply);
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
		// `process.env` inside a session is that session's view: its own variable, never a sibling's.
		expect(probeA.probe).toBe("probe-a");
		expect(probeB.probe).toBe("probe-b");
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
		// The spawned children finish and report back as turns of their own: let both sessions settle.
		for (const session of ["a", "b"]) {
			for (let attempt = 0; attempt < 300 && !(await state(client, session)).isSettled; attempt++) await Bun.sleep(100);
			expect((await state(client, session)).isSettled).toBe(true);
		}
	});

	test("process.env writes by a session's code stay in that session", async () => {
		const set = toolResults(await client.prompt("a", 'CALL shard_setenv {"value":"exported-a"}'));
		expect(set.find(result => result.toolName === "shard_setenv")?.isError).toBe(false);
		const readA = JSON.parse(toolResults(await client.prompt("a", "CALL shard_getenv {}")).find(item => item.toolName === "shard_getenv")!.text);
		const readB = JSON.parse(toolResults(await client.prompt("b", "CALL shard_getenv {}")).find(item => item.toolName === "shard_getenv")!.text);
		expect(readA.export).toBe("exported-a");
		expect(readB.export).toBeNull();
		// The commands A starts inherit it; B's do not.
		const bashA = await client.command("a", { type: "bash", command: 'echo "[$SHARD_EXPORT]"' });
		const bashB = await client.command("b", { type: "bash", command: 'echo "[$SHARD_EXPORT]"' });
		expect(dataOf<{ output: string }>(bashA).output.trim()).toBe("[exported-a]");
		expect(dataOf<{ output: string }>(bashB).output.trim()).toBe("[]");
	});

	test("login, logout and voice are refused per session", async () => {
		for (const type of ["login", "logout", "live_start", "dictation_start"]) {
			const refused = await client.command("a", { type, providerId: "x", credentialId: 1, captureId: "c" });
			expect(refused.success).toBe(false);
			expect(refused.code).toBe("unsupported_in_shard");
			expect(String(refused.error)).toMatch(/shard/);
		}
		expect((await state(client, "b")).model.id).toBe("mock-2");
	});

	test("a setting that drives process-wide state differently from the shard's is refused at open", async () => {
		const attempts = await Promise.all(
			["auto", "on"].map(value => client.request({ type: "shard_open", session: `fx${value}`, cwd: mkdir(home.root, `fx-${value}`), settings: { "secrets.enabled": value } })),
		);
		const refused = attempts.filter(response => response.success === false);
		expect(refused).toHaveLength(1);
		expect(refused[0].code).toBe("open_failed");
		expect(String(refused[0].error)).toContain("secrets.enabled");
		expect(String(refused[0].error)).toContain("process-wide in a shard");
		const accepted = attempts.find(response => response.success === true);
		expect(accepted).toBeDefined();
		await client.request({ type: "shard_close", session: accepted?.session });
	});

	test("an unhandled rejection is contained: warned, counted, and no session ends", async () => {
		const framesA = await client.prompt("a", "CALL shard_reject {}");
		expect(toolResults(framesA).find(result => result.toolName === "shard_reject")?.text).toBe("rejected");
		const warning = await client.waitFor(frame => frame.type === "shard_warning" && frame.code === "unhandled_rejection", 15_000, "shard_warning");
		expect(String(warning.error)).toContain("shard-reject");
		// The supervisor keeps session frames only: every open session is told through the documented notice.
		for (const session of ["a", "b"]) {
			const notice = await client.waitFor(
				frame => frame.session === session && frame.type === "notice" && frame.source === "shard" && String(frame.message).includes("shard-reject"),
				15_000,
				`shard notice for ${session}`,
			);
			expect(notice.level).toBe("warning");
		}
		const status = dataOf<{ unhandledRejections: number; sessions: { session: string; state: string }[] }>(await client.request({ type: "shard_status" }));
		expect(status.unhandledRejections).toBeGreaterThan(0);
		expect(status.sessions.every(entry => entry.state === "open")).toBe(true);
		expect((await state(client, "a")).model.id).toBe("mock-1");
		expect((await state(client, "b")).model.id).toBe("mock-2");
	});

	test("get_branch_messages lists each session's own requests only", async () => {
		await Promise.all([client.prompt("a", "SAY branch-alpha-request"), client.prompt("b", "SAY branch-bravo-request")]);
		const listA = JSON.stringify(dataOf<{ messages: unknown[] }>(await client.command("a", { type: "get_branch_messages" })).messages);
		const listB = JSON.stringify(dataOf<{ messages: unknown[] }>(await client.command("b", { type: "get_branch_messages" })).messages);
		expect(listA).toContain("branch-alpha-request");
		expect(listA).not.toContain("branch-bravo-request");
		expect(listB).toContain("branch-bravo-request");
		expect(listB).not.toContain("branch-alpha-request");
	});

	test("a tool that throws, calls process.exit or raises an uncaught exception costs only its own session", async () => {
		const thrown = toolResults(await client.prompt("a", "CALL shard_throw {}"));
		expect(thrown.find(result => result.toolName === "shard_throw")?.isError).toBe(true);
		const exited = toolResults(await client.prompt("a", "CALL shard_exit {}"));
		expect(exited.find(result => result.toolName === "shard_exit")?.text).toContain("ShardProcessExitError");
		expect(exited.find(result => result.toolName === "shard_exit")?.text).toContain("reallyExit refused: ShardProcessExitError");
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
			'CALL bash {"command":"(sleep 25; echo job-finished) &"}',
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
		const status = dataOf<{ sessions: { session: string }[]; projectDirFallbacks: number; projectDirFallbackSites: Record<string, number> }>(await client.request({ type: "shard_status" }));
		expect(status.sessions.map(entry => entry.session)).toEqual(["a"]);
		if (status.projectDirFallbacks !== 0) throw new Error(`project-dir defaults: ${JSON.stringify(status.projectDirFallbackSites)}`);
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
				await first.prompt(`k${index}`, 'CALL bash {"command":"sleep 60 &"}');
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

describe("rpc-shard: a flooding session cannot starve another", () => {
	test("B's answer overtakes A's backlog while the client is not reading", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url);
		const client = new ShardClient(home);
		try {
			await client.ready();
			expect((await client.open("a", { cwd: mkdir(home.root, "flood-a") })).success).toBe(true);
			expect((await client.open("b", { cwd: mkdir(home.root, "flood-b") })).success).toBe(true);
			client.pauseReading();
			const flood = 400;
			for (let index = 0; index < flood; index++) client.send({ type: "get_state", session: "a", id: `flood-${index}` });
			// A real wait: the engine must produce A's frames and fill the pipe before B asks.
			await Bun.sleep(2000);
			client.send({ type: "get_state", session: "b", id: "b-probe" });
			await Bun.sleep(500);
			client.resumeReading();
			const answer = await client.waitFor(frame => frame.session === "b" && frame.id === "b-probe", 60_000, "B's answer");
			const aAnswersBefore = client.frames.slice(0, client.frames.indexOf(answer)).filter(frame => frame.session === "a" && frame.type === "response").length;
			// FIFO would put B behind all 400; the fair queue lets it through after what the pipe already held.
			expect(aAnswersBefore).toBeLessThan(80);
			await client.waitFor(frame => frame.session === "a" && frame.id === `flood-${flood - 1}`, 60_000, "A's last answer");
			const afterwards = await client.command("b", { type: "get_state" });
			expect(afterwards.success).toBe(true);
		} finally {
			client.resumeReading();
			await client.stop();
			model.stop();
			home.cleanup();
		}
	}, 180_000);
});

describe("rpc-shard: MCP servers are per session", () => {
	test("two sessions with different MCP configs see only their own servers; closing one leaves the other's alive", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url, "");
		const client = new ShardClient(home);
		const server = path.resolve(import.meta.dir, "fixtures", "mcp-stdio-server.ts");
		const cwds = { a: mkdir(home.root, "mcp-a"), b: mkdir(home.root, "mcp-b") };
		for (const [tag, name] of [["a", "alpha"], ["b", "bravo"]] as const) {
			fs.writeFileSync(
				path.join(cwds[tag], ".mcp.json"),
				JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: ["--no-env-file", server, name] } } }),
			);
		}
		const alive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		try {
			await client.ready();
			// MCP tools mount as top-level tools (not eval namespaces) so the tool list shows them.
			for (const tag of ["a", "b"] as const) {
				const opened = await client.open(tag, { cwd: cwds[tag] });
				expect(opened.success).toBe(true);
			}
			// The server each session's own MCP manager started for its own cwd's config (tool visibility could
			// not be observed through the RPC surface of `rpc-ui` either, so the lifecycle is what this checks).
			const waitForPid = async (cwd: string): Promise<number> => {
				const file = path.join(cwd, "mcp.pid");
				for (let attempt = 0; attempt < 60 && !fs.existsSync(file); attempt++) await Bun.sleep(250);
				return Number(fs.readFileSync(file, "utf8"));
			};
			await Promise.all([waitForPid(cwds.a), waitForPid(cwds.b)]);
			const pidA = Number(fs.readFileSync(path.join(cwds.a, "mcp.pid"), "utf8"));
			const pidB = Number(fs.readFileSync(path.join(cwds.b, "mcp.pid"), "utf8"));
			expect(pidA).not.toBe(pidB);
			expect(alive(pidA) && alive(pidB)).toBe(true);
			expect((await client.request({ type: "shard_close", session: "a" })).success).toBe(true);
			expect(alive(pidB)).toBe(true);
			// A's server goes away with its session (its last lease), once it has wound down.
			const deadline = Date.now() + 15_000;
			while (alive(pidA) && Date.now() < deadline) await Bun.sleep(100);
			expect(alive(pidA)).toBe(false);
			expect(alive(pidB)).toBe(true);
		} finally {
			await client.stop();
			model.stop();
			home.cleanup();
		}
	}, 120_000);
});

describe("rpc-shard: lifecycle edge cases", () => {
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

	async function status(client: ShardClient) {
		return dataOf<{ strayFaults: number; draining: boolean; sessions: { session: string; state: string }[] }>(
			await client.request({ type: "shard_status" }),
		);
	}

	test("an interval a dead session left behind never ends the shard or the chat that reuses its id", async () => {
		const client = new ShardClient(home, { extraArgs: ["-e", EXTENSION] });
		try {
			await client.ready();
			expect((await client.open("a", { cwd: mkdir(home.root, "iv-a") })).success).toBe(true);
			expect((await client.open("b", { cwd: mkdir(home.root, "iv-b") })).success).toBe(true);
			await client.command("a", { type: "prompt", message: "CALL shard_interval {}" });
			const ended = await client.waitFor(frame => frame.type === "shard_session_ended" && frame.session === "a", 30_000, "a ended");
			expect(ended.reason).toBe("fault");
			// The same chat id opens again while the old incarnation's interval keeps throwing.
			const reopened = await client.open("a", { cwd: mkdir(home.root, "iv-a2") });
			expect(reopened.success).toBe(true);
			const endedFrames = client.frames.filter(frame => frame.type === "shard_session_ended" && frame.session === "a");
			let current = await status(client);
			for (let attempt = 0; attempt < 100 && current.strayFaults < 2; attempt++) {
				await Bun.sleep(50);
				current = await status(client);
			}
			// The leftover interval kept throwing: contained, counted, never fatal and never the new chat's fault.
			expect(current.strayFaults).toBeGreaterThanOrEqual(2);
			expect(current.sessions.map(entry => `${entry.session}:${entry.state}`).sort()).toEqual(["a:open", "b:open"]);
			expect(client.frames.filter(frame => frame.type === "shard_session_ended" && frame.session === "a")).toHaveLength(endedFrames.length);
			expect((await state(client, "a")).model.id).toBe("mock-1");
			expect((await state(client, "b")).model.id).toBe("mock-1");
			expect(client.proc.killed).toBe(false);
		} finally {
			await client.stop();
		}
	});

	test("a session closed while it opens is disposed, its held commands are answered, and a bad session id is never echoed", async () => {
		const client = new ShardClient(home);
		try {
			await client.ready();
			const cwd = mkdir(home.root, "cwo");
			client.send({ type: "shard_open", session: "w", id: "o", cwd });
			client.send({ type: "get_state", session: "w", id: "held" });
			client.send({ type: "shard_close", session: "w", id: "x" });
			const open = await client.waitFor(frame => frame.type === "response" && frame.id === "o", 60_000, "open answer");
			expect(open.success).toBe(false);
			expect(open.code).toBe("closed_while_opening");
			const held = await client.waitFor(frame => frame.type === "response" && frame.id === "held", 30_000, "held answer");
			expect(held.code === "closed_while_opening" || held.code === "session_closing").toBe(true);
			const closed = await client.waitFor(frame => frame.type === "response" && frame.id === "x", 60_000, "close answer");
			expect(closed.success).toBe(true);
			// The slot is free and the id usable again.
			expect((await client.open("w", { cwd })).success).toBe(true);
			for (const bad of ["", "x".repeat(300), "bad id", 'q"uote']) {
				const answer = await client.request({ type: "get_state", session: bad });
				expect(answer.code).toBe("unknown_session");
				expect("session" in answer).toBe(false);
			}
		} finally {
			await client.stop();
		}
	});

	test("commands run with their own session's settings answering global lookups", async () => {
		const client = new ShardClient(home);
		try {
			await client.ready();
			const limited = mkdir(home.root, "cols-a");
			fs.mkdirSync(path.join(limited, ".omp"), { recursive: true });
			fs.writeFileSync(path.join(limited, ".omp", "config.yml"), "tools:\n  outputMaxColumns: 40\n");
			expect((await client.open("narrow", { cwd: limited })).success).toBe(true);
			expect((await client.open("wide", { cwd: mkdir(home.root, "cols-b") })).success).toBe(true);
			const command = "printf 'x%.0s' $(seq 1 300); echo";
			const narrow = dataOf<{ output: string }>(await client.command("narrow", { type: "bash", command })).output;
			const wide = dataOf<{ output: string }>(await client.command("wide", { type: "bash", command })).output;
			expect(wide.replaceAll(/[^x]/g, "").length).toBe(300);
			expect(narrow.replaceAll(/[^x]/g, "").length).toBeLessThan(300);
		} finally {
			await client.stop();
		}
	});

	test("a session whose extension sources differ from the shard's is refused naming the source", async () => {
		const client = new ShardClient(home);
		try {
			await client.ready();
			expect((await client.open("plain", { cwd: mkdir(home.root, "ext-a") })).success).toBe(true);
			const withExtension = mkdir(home.root, "ext-b");
			fs.mkdirSync(path.join(withExtension, ".omp", "extensions"), { recursive: true });
			fs.writeFileSync(path.join(withExtension, ".omp", "extensions", "probe-ext.ts"), "export default () => {};\n");
			const refused = await client.request({ type: "shard_open", session: "ext", cwd: withExtension });
			expect(refused.success).toBe(false);
			expect(refused.code).toBe("open_failed");
			expect(String(refused.error)).toContain("extension sources differ");
			expect(String(refused.error)).toContain("probe-ext.ts");
			expect((await state(client, "plain")).model.id).toBe("mock-1");
		} finally {
			await client.stop();
		}
	});

	test("a close that does not finish in time drains the shard: new opens are refused and it retires when its live sessions end", async () => {
		const client = new ShardClient(home);
		try {
			await client.ready();
			for (const id of ["d1", "d2"]) expect((await client.open(id, { cwd: mkdir(home.root, `dr-${id}`) })).success).toBe(true);
			await client.prompt("d1", 'CALL bash {"command":"sleep 30","timeout":1.5}');
			const closed = await client.request({ type: "shard_close", session: "d1", timeoutMs: 1 });
			expect(closed.success).toBe(false);
			expect(closed.code).toBe("close_timeout");
			const draining = await client.waitFor(frame => frame.type === "shard_draining", 15_000, "shard_draining");
			expect(typeof draining.reason).toBe("string");
			const refused = await client.request({ type: "shard_open", session: "d3", cwd: mkdir(home.root, "dr-d3") });
			expect(refused.code).toBe("shard_draining");
			expect((await status(client)).draining).toBe(true);
			// Its live session still works; when the last live session ends the shard retires by itself.
			expect((await state(client, "d2")).model.id).toBe("mock-1");
			expect((await client.request({ type: "shard_close", session: "d2" })).success).toBe(true);
			await client.waitFor(frame => frame.type === "shard_retired", 30_000, "shard_retired");
			expect(await client.exited).toBe(0);
		} finally {
			await client.stop().catch(() => {});
		}
	});
});

describe("rpc-shard: a session's cwd moves without moving the process or its siblings", () => {
	test("/wt and /move change only the calling session's cwd; a restart from its transcript lands in the moved cwd", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url);
		const client = new ShardClient(home);
		const git = (cwd: string, ...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		const real = (value: string) => fs.realpathSync(value.trim());
		const run = async (session: string, command: string): Promise<string> =>
			dataOf<{ output: string }>(await client.command(session, { type: "bash", command })).output.trim();
		const command = async (session: string, message: string): Promise<string> => {
			const before = client.frames.length;
			expect((await client.command(session, { type: "prompt", message })).success).toBe(true);
			const output = await client.waitFor(
				frame => frame.session === session && frame.type === "command_output" && client.frames.indexOf(frame) >= before,
				60_000,
				`${message} output`,
			);
			return String(output.text);
		};
		try {
			const repoA = mkdir(home.root, "wt-repo-a");
			git(repoA, "init", "-q", "-b", "main");
			fs.writeFileSync(path.join(repoA, "tracked.txt"), "tracked-in-a\n");
			git(repoA, "add", ".");
			git(repoA, "commit", "-q", "-m", "init");
			const cwdB = mkdir(home.root, "wt-b");
			fs.writeFileSync(path.join(cwdB, "only-b.txt"), "b-file\n");
			const moved = mkdir(home.root, "wt-moved");
			fs.writeFileSync(path.join(moved, "in-moved.txt"), "moved-file\n");
			await client.ready();
			expect((await client.open("a", { cwd: repoA })).success).toBe(true);
			expect((await client.open("b", { cwd: cwdB })).success).toBe(true);

			await client.prompt("a", "SAY a-says-before-moving");
			const worktreeOutput = await command("a", "/wt feature-x");
			expect(worktreeOutput).toContain("feature-x");
			const inWorktree = real(await run("a", "pwd"));
			expect(inWorktree).not.toBe(real(repoA));
			expect(await run("a", "cat tracked.txt")).toBe("tracked-in-a");
			// B did not move.
			expect(real(await run("b", "pwd"))).toBe(real(cwdB));
			expect(await run("b", "cat only-b.txt")).toBe("b-file");
			expect(await run("b", "ls tracked.txt 2>&1; true")).toContain("No such file");

			expect(await command("a", `/move ${moved}`)).toContain("Moved to");
			expect(real(await run("a", "pwd"))).toBe(real(moved));
			expect(await run("a", "cat in-moved.txt")).toBe("moved-file");
			expect(real(await run("b", "pwd"))).toBe(real(cwdB));
			expect(await run("b", "cat only-b.txt")).toBe("b-file");
			const status = dataOf<{ sessions: { session: string; cwd: string }[] }>(await client.request({ type: "shard_status" }));
			expect(real(status.sessions.find(entry => entry.session === "a")?.cwd ?? "")).toBe(real(moved));
			expect(real(status.sessions.find(entry => entry.session === "b")?.cwd ?? "")).toBe(real(cwdB));

			// Restart from the transcript: the moved session file opens in the moved cwd.
			const sessionFile = (await state(client, "a")).sessionFile;
			expect((await client.request({ type: "shard_close", session: "a" })).success).toBe(true);
			expect(real(await run("b", "pwd"))).toBe(real(cwdB));
			expect((await client.open("a2", { cwd: moved })).success).toBe(true);
			const resumed = await client.command("a2", { type: "open_session", sessionDir: path.dirname(sessionFile) });
			expect(resumed.success).toBe(true);
			expect(dataOf<{ resumed: boolean }>(resumed).resumed).toBe(true);
			expect(real(await run("a2", "pwd"))).toBe(real(moved));
			expect(await run("a2", "cat in-moved.txt")).toBe("moved-file");
		} finally {
			await client.stop();
			model.stop();
			home.cleanup();
		}
	}, 180_000);
});

describe("rpc-shard: two sessions in one folder read it as separate processes would", () => {
	test("a project rule edited after A opened is what B sees at open; a project config edit reaches the running session live", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url);
		const client = new ShardClient(home);
		try {
			await client.ready();
			const folder = mkdir(home.root, "same-folder");
			fs.mkdirSync(path.join(folder, ".omp", "rules"), { recursive: true });
			const rule = path.join(folder, ".omp", "rules", "tag-rule.md");
			const writeRule = (text: string) => fs.writeFileSync(rule, `---\ndescription: tag\nalwaysApply: true\n---\n${text}\n`);
			writeRule("RULE-VERSION-ONE");
			expect((await client.open("a", { cwd: folder })).success).toBe(true);
			expect((await state(client, "a")).systemPrompt.join("\n")).toContain("RULE-VERSION-ONE");
			writeRule("RULE-VERSION-TWO");
			expect((await client.open("b", { cwd: folder })).success).toBe(true);
			const promptB = (await state(client, "b")).systemPrompt.join("\n");
			expect(promptB).toContain("RULE-VERSION-TWO");
			expect(promptB).not.toContain("RULE-VERSION-ONE");
			// A keeps what it loaded, as a running process would.
			expect((await state(client, "a")).systemPrompt.join("\n")).toContain("RULE-VERSION-ONE");

			// Live project config: A narrows its bash output by editing the folder's config; the other folder is untouched.
			const other = mkdir(home.root, "other-folder");
			expect((await client.open("c", { cwd: other })).success).toBe(true);
			const command = "printf 'x%.0s' $(seq 1 300); echo";
			const width = async (session: string) =>
				dataOf<{ output: string }>(await client.command(session, { type: "bash", command })).output.replaceAll(/[^x]/g, "").length;
			expect(await width("a")).toBe(300);
			fs.mkdirSync(path.join(folder, ".omp"), { recursive: true });
			fs.writeFileSync(path.join(folder, ".omp", "config.yml"), "tools:\n  outputMaxColumns: 40\n");
			let narrowed = 300;
			for (let attempt = 0; attempt < 60 && narrowed >= 300; attempt++) {
				await Bun.sleep(250);
				narrowed = await width("a");
			}
			expect(narrowed).toBeLessThan(300);
			expect(await width("c")).toBe(300);
		} finally {
			await client.stop();
			model.stop();
			home.cleanup();
		}
	}, 120_000);
});

describe("rpc-shard: language servers are per session", () => {
	test("two sessions in one folder get one server each; closing one stops only its own", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url);
		const client = new ShardClient(home);
		const server = path.resolve(import.meta.dir, "fixtures", "fake-lsp-server.ts");
		const count = (): number => {
			const out = Bun.spawnSync(["pgrep", "-f", server]).stdout.toString().trim();
			return out ? out.split("\n").length : 0;
		};
		try {
			await client.ready();
			const folder = mkdir(home.root, "lsp-folder");
			fs.mkdirSync(path.join(folder, ".omp"), { recursive: true });
			fs.writeFileSync(
				path.join(folder, ".omp", "lsp.json"),
				JSON.stringify({ servers: { "fake-ls": { command: process.execPath, args: ["--no-env-file", server], fileTypes: [".xyz"], rootMarkers: ["xyz.project"] } } }),
			);
			fs.writeFileSync(path.join(folder, "xyz.project"), "");
			fs.writeFileSync(path.join(folder, "main.xyz"), "content\n");
			expect((await client.open("a", { cwd: folder })).success).toBe(true);
			expect((await client.open("b", { cwd: folder })).success).toBe(true);
			const diagnostics = `CALL lsp ${JSON.stringify({ action: "diagnostics", file: path.join(folder, "main.xyz") })}`;
			await client.prompt("a", diagnostics, 90_000);
			expect(count()).toBe(1);
			await client.prompt("b", diagnostics, 90_000);
			// One server per session: the second session did not attach to the first one's process.
			expect(count()).toBe(2);
			expect((await client.request({ type: "shard_close", session: "a" })).success).toBe(true);
			let remaining = count();
			for (let attempt = 0; attempt < 60 && remaining !== 1; attempt++) {
				await Bun.sleep(250);
				remaining = count();
			}
			expect(remaining).toBe(1);
			const again = toolResults(await client.prompt("b", diagnostics, 90_000));
			expect(again.find(result => result.toolName === "lsp")?.isError).toBe(false);
			expect(count()).toBe(1);
		} finally {
			await client.stop();
			model.stop();
			home.cleanup();
		}
	}, 180_000);
});

describe("rpc-shard: debug sessions are per session", () => {
	test("each session debugs through its own adapter; ending one terminates only its own", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url);
		const client = new ShardClient(home);
		const adapter = path.resolve(import.meta.dir, "fixtures", "stub-dap-adapter.ts");
		const count = (): number => {
			const out = Bun.spawnSync(["pgrep", "-f", adapter]).stdout.toString().trim();
			return out ? out.split("\n").length : 0;
		};
		try {
			await client.ready();
			const folder = mkdir(home.root, "dap-folder");
			fs.mkdirSync(path.join(folder, ".omp"), { recursive: true });
			fs.writeFileSync(
				path.join(folder, ".omp", "dap.json"),
				JSON.stringify({ adapters: { stub: { command: process.execPath, args: ["--no-env-file", adapter], fileTypes: [".stub"], languages: ["stub"] } } }),
			);
			fs.writeFileSync(path.join(folder, "prog.stub"), "x\n");
			expect((await client.open("a", { cwd: folder, settings: { "debug.enabled": true } })).success).toBe(true);
			expect((await client.open("b", { cwd: folder, settings: { "debug.enabled": true } })).success).toBe(true);
			const launch = `CALL debug ${JSON.stringify({ action: "launch", program: path.join(folder, "prog.stub"), adapter: "stub" })}`;
			const launched = toolResults(await client.prompt("a", launch, 90_000)).find(result => result.toolName === "debug");
			expect(launched?.isError, launched?.text).toBe(false);
			expect(count()).toBe(1);
			// B has no debug session of its own yet: A's is not "the active session" for B.
			const before = toolResults(await client.prompt("b", `CALL debug ${JSON.stringify({ action: "sessions" })}`)).find(result => result.toolName === "debug");
			expect(before?.text).not.toContain("stub");
			const launchedB = toolResults(await client.prompt("b", launch, 90_000)).find(result => result.toolName === "debug");
			expect(launchedB?.isError, launchedB?.text).toBe(false);
			expect(count()).toBe(2);
			expect((await client.request({ type: "shard_close", session: "a" })).success).toBe(true);
			let remaining = count();
			for (let attempt = 0; attempt < 60 && remaining !== 1; attempt++) {
				await Bun.sleep(250);
				remaining = count();
			}
			expect(remaining).toBe(1);
			const threads = toolResults(await client.prompt("b", `CALL debug ${JSON.stringify({ action: "threads" })}`)).find(result => result.toolName === "debug");
			expect(threads?.isError, threads?.text).toBe(false);
			expect(threads?.text).toContain("stub-thread");
		} finally {
			await client.stop();
			model.stop();
			home.cleanup();
		}
	}, 180_000);
});

describe("rpc-shard: signed-out session open without a model", () => {
	test("opens a shard session without a model, rejects prompts cleanly, and still rejects explicit unknown models", async () => {
		const model = startMockModel();
		const home = createShardHome(model.url);
		fs.rmSync(path.join(home.agentDir, "models.yml"), { force: true });
		fs.writeFileSync(home.overlayPath, "models:\n  offline: true\nmcp:\n  ambientDiscovery: false\n");
		const client = new ShardClient(home, { extraArgs: ["--oauth-only"] });
		try {
			await client.ready();
			const folder = mkdir(home.root, "signed-out");
			const opened = await client.open("s0", { cwd: folder });
			expect(opened.success, JSON.stringify(opened)).toBe(true);
			const s0 = await state(client, "s0");
			expect(s0.model).toBeUndefined();
			expect(s0.ambientKeysBlocked).toBe(true);

			const prompted = await client.command("s0", { type: "prompt", message: "hello" });
			expect(prompted.success).toBe(true);
			const failure = await client.waitFor(
				frame =>
					frame.session === "s0" &&
					((frame.type === "response" && frame.command === "prompt" && frame.success === false) ||
						(frame.type === "error" && typeof frame.error === "string") ||
						(frame.type === "notice" && frame.level === "error")),
				10_000,
			);
			expect(JSON.stringify(failure)).toContain("No model selected");

			const badModel = await client.request({
				type: "shard_open",
				session: "s1",
				cwd: folder,
				model: { provider: "nonexistent", modelId: "does-not-exist" },
			});
			expect(badModel.success).toBe(false);
			expect(badModel.code).toBe("open_failed");
		} finally {
			await client.stop();
			model.stop();
			home.cleanup();
		}
	});
});
