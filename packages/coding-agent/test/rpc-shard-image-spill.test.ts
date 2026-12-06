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
 * Screenshots a finished tool call leaves in `details` live in a per-session spill file (image-spill.ts). Two engines run
 * the same script, one with spilling on and one with `PI_IMAGE_SPILL=0`: every transcript page and every resumed page must
 * be byte-identical, and a shard's sessions never see each other's screenshots.
 */

setDefaultTimeout(180_000);

const EXTENSION = path.resolve(import.meta.dir, "fixtures", "shard-ext.ts");

interface Message {
	role: string;
	toolName?: string;
	content?: unknown;
	details?: { rawContent?: { data: string }[] };
}

async function transcript(client: ShardClient, session: string): Promise<{ text: string; messages: Message[] }> {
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
	return { text: resultText(messages), messages };
}

function resultOf(messages: Message[]): Message | undefined {
	return messages.find(message => message.role === "toolResult" && message.toolName === "shard_shot");
}

function shotOf(messages: Message[]): string {
	return resultOf(messages)?.details?.rawContent?.[0]?.data ?? "";
}

/** What the model and the client read of the tool result: its content and its details, serialized. */
function resultText(messages: Message[]): string {
	const result = resultOf(messages);
	return JSON.stringify({ content: result?.content, details: result?.details });
}

interface Run {
	stats: Record<string, { count: number; reads: number } | null>;
	live: Record<string, { text: string; shot: string }>;
	resumed: Record<string, { text: string; shot: string }>;
}

describe("rpc-shard: screenshots in tool-result details", () => {
	let model: MockModel;
	const homes: ShardHome[] = [];
	const clients: ShardClient[] = [];

	beforeAll(() => {
		model = startMockModel();
	});
	afterAll(async () => {
		for (const client of clients) {
			client.proc.kill();
			await client.exited;
		}
		for (const home of homes) home.cleanup();
		model.stop();
	});

	async function run(spill: boolean): Promise<Run> {
		const home = createShardHome(model.url);
		homes.push(home);
		const client = new ShardClient(home, {
			extraArgs: ["-e", EXTENSION],
			env: { PI_IMAGE_SPILL: spill ? "1" : "0" },
		});
		clients.push(client);
		await client.ready();
		const dirs = new Map<string, string>();
		const files = new Map<string, string>();
		for (const tag of ["a", "b"]) {
			const cwd = path.join(home.root, `work-${tag}`);
			fs.mkdirSync(cwd, { recursive: true });
			dirs.set(tag, cwd);
			const opened = await client.open(tag, {
				cwd,
				env: { SHARD_PROBE: `probe-${tag}` },
				model: { provider: "mock", modelId: "mock-1" },
			});
			expect(opened.success).toBe(true);
		}
		for (const tag of ["a", "b"]) {
			const frames: Frame[] = await client.prompt(tag, "CALL shard_shot {}");
			expect(frames.some(frame => frame.type === "agent_end")).toBe(true);
			const state = await client.command(tag, { type: "get_state" });
			files.set(tag, (state.data as { sessionFile: string }).sessionFile);
		}
		const stats: Run["stats"] = {};
		const live: Run["live"] = {};
		for (const tag of ["a", "b"]) {
			const page = await transcript(client, tag);
			live[tag] = { text: page.text, shot: shotOf(page.messages) };
		}

		// What the engine did with its copy: spilled when on (and read back by the pages above), untouched when off.
		for (const tag of ["a", "b"]) {
			const frames: Frame[] = await client.prompt(tag, "CALL shard_spill_stats {}");
			const reported = frames.find(
				frame => frame.type === "tool_execution_end" && frame.toolName === "shard_spill_stats",
			);
			const text = ((reported?.result as { content?: { text?: string }[] } | undefined)?.content ?? [])
				.map(part => part.text ?? "")
				.join("");
			stats[tag] = JSON.parse(text) as Run["stats"][string];
		}

		// The journal holds the screenshot inline, whatever the engine did with its copy.
		for (const tag of ["a", "b"]) expect(fs.readFileSync(files.get(tag)!, "utf8")).toContain(live[tag]!.shot);

		// Kill the shard and resume both sessions from their journals in a fresh one.
		client.proc.kill();
		await client.exited;
		const fresh = new ShardClient(home, { extraArgs: ["-e", EXTENSION], env: { PI_IMAGE_SPILL: spill ? "1" : "0" } });
		clients.push(fresh);
		await fresh.ready();
		const resumed: Run["resumed"] = {};
		for (const tag of ["a", "b"]) {
			const reopened = await fresh.open(tag, {
				cwd: dirs.get(tag)!,
				env: { SHARD_PROBE: `probe-${tag}` },
				model: { provider: "mock", modelId: "mock-1" },
			});
			expect(reopened.success).toBe(true);
			const resume = await fresh.command(tag, { type: "open_session", sessionDir: path.dirname(files.get(tag)!) });
			expect(resume.success).toBe(true);
			expect((resume.data as { resumed: boolean }).resumed).toBe(true);
			const page = await transcript(fresh, tag);
			resumed[tag] = { ...page, shot: shotOf(page.messages) };
		}
		return { stats, live, resumed };
	}

	test("pages are byte-identical with and without spilling, live and after a resume, and sessions keep their own screenshots", async () => {
		const on = await run(true);
		const off = await run(false);
		for (const tag of ["a", "b"]) {
			expect(on.stats[tag]!.count).toBeGreaterThanOrEqual(1);
			expect(on.stats[tag]!.reads).toBeGreaterThanOrEqual(1);
			expect(off.stats[tag]).toBeNull();
			expect(on.live[tag]!.shot.length).toBeGreaterThan(100_000);
			expect(on.live[tag]!.text).toBe(off.live[tag]!.text);
			expect(on.resumed[tag]!.text).toBe(off.resumed[tag]!.text);
			expect(on.resumed[tag]!.shot).toBe(on.live[tag]!.shot);
		}
		// Same size, same position in each session's spill file, different bytes: no handle resolves another session's file.
		expect(on.live.a!.shot).not.toBe(on.live.b!.shot);
		expect(on.live.a!.shot.length).toBe(on.live.b!.shot.length);
		expect(on.resumed.a!.shot).toBe(on.live.a!.shot);
		expect(on.resumed.b!.shot).toBe(on.live.b!.shot);
	});
});
