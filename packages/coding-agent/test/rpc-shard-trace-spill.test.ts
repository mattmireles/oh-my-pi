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
 * A finished bash call's shell trace (`details.trace`) lives in a per-session spill file (image-spill.ts). The engine
 * that ran the call, a fresh engine resuming its journal with spilling on, and one with `PI_TRACE_SPILL=0` must serve the
 * same transcript bytes, and each session of a shard sees its own trace.
 */

setDefaultTimeout(180_000);

const EXTENSION = path.resolve(import.meta.dir, "fixtures", "shard-ext.ts");
const COMMAND = (tag: string) => `for i in $(seq 1 120); do echo ${tag}-line-$i; done`;

interface Message {
	role: string;
	toolName?: string;
	content?: unknown;
	details?: { trace?: { history?: unknown[]; units?: unknown[] } };
}

async function transcript(client: ShardClient, session: string): Promise<Message[]> {
	const messages: Message[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 40; page++) {
		const response = await client.command(session, {
			type: "get_messages_page",
			transcript: true,
			limit: 8,
			...(cursor ? { cursor } : {}),
		});
		expect(response.success).toBe(true);
		const data = response.data as { messages: Message[]; nextCursor?: string };
		messages.push(...data.messages);
		cursor = data.nextCursor;
		if (!cursor) break;
	}
	return messages;
}

/** What the model and the client read of the bash result: its content and its details (trace included), serialized. */
function bashResult(messages: Message[]): string {
	const result = messages.find(message => message.role === "toolResult" && message.toolName === "bash");
	return JSON.stringify({ content: result?.content, details: result?.details });
}

describe("rpc-shard: shell traces in bash results", () => {
	let model: MockModel;
	let home: ShardHome;
	const clients: ShardClient[] = [];

	beforeAll(() => {
		model = startMockModel();
		home = createShardHome(model.url);
	});
	afterAll(async () => {
		for (const client of clients) {
			client.kill();
			await client.exited;
		}
		home.cleanup();
		model.stop();
	});

	async function shard(env: Record<string, string>): Promise<ShardClient> {
		const client = new ShardClient(home, { extraArgs: ["-e", EXTENSION], env });
		clients.push(client);
		await client.ready();
		return client;
	}

	test("live, resumed with spilling and resumed without it serve the same transcript; sessions keep their own traces", async () => {
		const spec = (tag: string) => ({
			cwd: path.join(home.root, `work-${tag}`),
			env: { SHARD_PROBE: `probe-${tag}` },
			model: { provider: "mock", modelId: "mock-1" },
		});
		const first = await shard({});
		const files = new Map<string, string>();
		const live = new Map<string, string>();
		for (const tag of ["a", "b"]) {
			fs.mkdirSync(spec(tag).cwd, { recursive: true });
			expect((await first.open(tag, spec(tag))).success).toBe(true);
		}
		for (const tag of ["a", "b"]) {
			const frames: Frame[] = await first.prompt(tag, `CALL bash ${JSON.stringify({ command: COMMAND(tag) })}`);
			expect(frames.some(frame => frame.type === "agent_end")).toBe(true);
			files.set(
				tag,
				((await first.command(tag, { type: "get_state" })).data as { sessionFile: string }).sessionFile,
			);
		}
		for (const tag of ["a", "b"]) {
			const messages = await transcript(first, tag);
			const result = bashResult(messages);
			expect(result).toContain(`${tag}-line-120`);
			expect(JSON.stringify(messages.find(m => m.toolName === "bash")?.details?.trace?.history)).toContain(
				`${tag}-line-`,
			);
			live.set(tag, result);
			// What the engine did with its copy: spilled and read back by the pages above.
			const stats = await first.prompt(tag, "CALL shard_spill_stats {}");
			const reported = stats.find(
				frame => frame.type === "tool_execution_end" && frame.toolName === "shard_spill_stats",
			);
			const text = ((reported?.result as { content?: { text?: string }[] } | undefined)?.content ?? [])
				.map(part => part.text ?? "")
				.join("");
			const counters = JSON.parse(text) as { traceFields: number; reads: number };
			expect(counters.traceFields).toBeGreaterThanOrEqual(1);
			expect(counters.reads).toBeGreaterThanOrEqual(1);
		}
		// Each session's trace names its own command.
		expect(live.get("a")).not.toContain("b-line-");
		expect(live.get("b")).not.toContain("a-line-");
		first.kill();
		await first.exited;

		for (const env of [{}, { PI_TRACE_SPILL: "0" }] as Record<string, string>[]) {
			const fresh = await shard(env);
			for (const tag of ["a", "b"]) {
				expect((await fresh.open(tag, spec(tag))).success).toBe(true);
				const resume = await fresh.command(tag, {
					type: "open_session",
					sessionDir: path.dirname(files.get(tag)!),
				});
				expect((resume.data as { resumed: boolean }).resumed).toBe(true);
				expect(bashResult(await transcript(fresh, tag))).toBe(live.get(tag)!);
			}
			fresh.kill();
			await fresh.exited;
		}
	});
});
