import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createShardHome, type MockModel, ShardClient, type ShardHome, startMockModel } from "./helpers/shard-harness";

/**
 * A finished subagent stays messageable and readable once its session is reopened: here by a second engine process that
 * opens the first one's journal (the app relaunched, a worker restarted, an idle engine hibernated), through a real
 * `rpc-shard` engine with the cold-revive factory the engine installs itself.
 */

setDefaultTimeout(180_000);

interface Page {
	messages: { role: string; content?: unknown }[];
	entries: unknown[];
}

describe("rpc-shard: finished subagents after the session is reopened", () => {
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

	async function shard(): Promise<ShardClient> {
		const client = new ShardClient(home);
		clients.push(client);
		await client.ready();
		return client;
	}

	test("a new engine process messages and reads the subagent a dead one finished", async () => {
		const cwd = path.join(home.root, "work");
		fs.mkdirSync(cwd, { recursive: true });
		const first = await shard();
		const spec = { cwd, model: { provider: "mock", modelId: "mock-1" } };
		expect((await first.open("a", spec)).success).toBe(true);
		const frames = await first.prompt(
			"a",
			`CALL task ${JSON.stringify({ name: "Reopened", task: "say hello", solutionSpace: "one step: answer" })}`,
			120_000,
		);
		expect(frames.some(frame => frame.type === "agent_end")).toBe(true);
		const state = await first.command("a", { type: "get_state" });
		const sessionFile = (state.data as { sessionFile: string }).sessionFile;
		const childFile = path.join(sessionFile.slice(0, -".jsonl".length), "Reopened.jsonl");
		// The task runs in the background: wait until its journal ends in a finished turn and the roster is empty.
		const finishedBy = Date.now() + 90_000;
		for (;;) {
			const listed = await first.command("a", { type: "get_subagents" });
			const done = (listed.data as { subagents: unknown[] }).subagents.length === 0;
			const lines = fs.existsSync(childFile) ? fs.readFileSync(childFile, "utf8").trimEnd().split("\n") : [];
			if (done && lines.length > 0 && lines.at(-1)!.includes('"stopReason":"stop"')) break;
			if (Date.now() > finishedBy) throw new Error(`subagent never finished: ${lines.at(-1)?.slice(0, 300)}`);
			await Bun.sleep(200);
		}
		await Bun.sleep(1000);
		first.kill();
		await first.exited;

		const second = await shard();
		expect((await second.open("a", spec)).success).toBe(true);
		const opened = await second.command("a", { type: "open_session", sessionDir: path.dirname(sessionFile) });
		expect(opened.success).toBe(true);
		expect((opened.data as { resumed: boolean }).resumed).toBe(true);

		// Reading by id works without a scan having run, and the running roster stays empty.
		const read = await second.command("a", { type: "get_subagent_messages", subagentId: "Reopened" });
		expect(read.success).toBe(true);
		expect((read.data as { sessionFile: string }).sessionFile).toBe(childFile);
		const before = (read.data as Page).messages.length;
		expect(before).toBeGreaterThan(0);
		const listed = await second.command("a", { type: "get_subagents" });
		expect((listed.data as { subagents: unknown[] }).subagents).toEqual([]);
		const steered = await second.command("a", { type: "steer_subagent", subagentId: "Reopened", message: "x" });
		expect(steered.success).toBe(false);

		const sent = await second.command("a", {
			type: "message_subagent",
			subagentId: "Reopened",
			message: "SAY and now a follow-up",
		});
		expect(sent.error ?? "").toBe("");
		expect(sent.success).toBe(true);
		const deadline = Date.now() + 60_000;
		let after = before;
		let page: Page = { messages: [], entries: [] };
		while (Date.now() < deadline) {
			const reread = await second.command("a", { type: "get_subagent_messages", subagentId: "Reopened" });
			page = reread.data as Page;
			after = page.messages.length;
			if (after > before && page.messages.at(-1)?.role === "assistant") break;
			await Bun.sleep(200);
		}
		// The message arrives in the subagent's own transcript, and the revived subagent answers it.
		expect(JSON.stringify(page.entries)).toContain("and now a follow-up");
		expect(page.messages.at(-1)?.role).toBe("assistant");

		const refused = await second.command("a", { type: "message_subagent", subagentId: "Nobody", message: "hi" });
		expect(refused.success).toBe(false);
		expect(refused.error).toBe("Subagent not available: Nobody");
	});

	test("two sessions of one shard with a subagent of the same id keep their own, parented to their own root", async () => {
		const extension = path.resolve(import.meta.dir, "fixtures", "shard-ext.ts");
		const spec = (tag: string) => ({
			cwd: path.join(home.root, `same-${tag}`),
			model: { provider: "mock", modelId: "mock-1" },
		});
		const open = async (client: ShardClient, tag: string) => {
			fs.mkdirSync(spec(tag).cwd, { recursive: true });
			expect((await client.open(tag, spec(tag))).success).toBe(true);
		};
		const first = new ShardClient(home, { extraArgs: ["-e", extension] });
		clients.push(first);
		await first.ready();
		const files = new Map<string, string>();
		for (const tag of ["a", "b"]) {
			await open(first, tag);
			await first.prompt(
				tag,
				`CALL task ${JSON.stringify({ name: "Same", task: `say hello from ${tag}`, solutionSpace: "one step: answer" })}`,
				120_000,
			);
			files.set(
				tag,
				((await first.command(tag, { type: "get_state" })).data as { sessionFile: string }).sessionFile,
			);
		}
		const child = (tag: string) => path.join(files.get(tag)!.slice(0, -".jsonl".length), "Same.jsonl");
		const finishedBy = Date.now() + 90_000;
		for (const tag of ["a", "b"]) {
			for (;;) {
				const listed = await first.command(tag, { type: "get_subagents" });
				const lines = fs.existsSync(child(tag)) ? fs.readFileSync(child(tag), "utf8").trimEnd().split("\n") : [];
				if (
					(listed.data as { subagents: unknown[] }).subagents.length === 0 &&
					lines.at(-1)?.includes('"stopReason":"stop"')
				)
					break;
				if (Date.now() > finishedBy) throw new Error(`subagent of ${tag} never finished`);
				await Bun.sleep(200);
			}
		}
		await Bun.sleep(1000);
		first.kill();
		await first.exited;

		const second = new ShardClient(home, { extraArgs: ["-e", extension] });
		clients.push(second);
		await second.ready();
		for (const tag of ["a", "b"]) {
			await open(second, tag);
			const resume = await second.command(tag, { type: "open_session", sessionDir: path.dirname(files.get(tag)!) });
			expect((resume.data as { resumed: boolean }).resumed).toBe(true);
		}
		for (const tag of ["a", "b"]) {
			const read = await second.command(tag, { type: "get_subagent_messages", subagentId: "Same" });
			expect((read.data as { sessionFile: string }).sessionFile).toBe(child(tag));
			expect(JSON.stringify((read.data as Page).messages)).toContain(`say hello from ${tag}`);
		}
		for (const tag of ["a", "b"]) {
			const sent = await second.command(tag, {
				type: "message_subagent",
				subagentId: "Same",
				message: `SAY note for ${tag}`,
			});
			expect(sent.success).toBe(true);
		}
		for (const tag of ["a", "b"]) {
			const other = tag === "a" ? "b" : "a";
			const deadline = Date.now() + 60_000;
			let entries = "";
			while (Date.now() < deadline) {
				const reread = await second.command(tag, { type: "get_subagent_messages", subagentId: "Same" });
				entries = JSON.stringify((reread.data as Page).entries);
				if (entries.includes(`note for ${tag}`) && (reread.data as Page).messages.at(-1)?.role === "assistant")
					break;
				await Bun.sleep(200);
			}
			expect(entries).toContain(`note for ${tag}`);
			expect(entries).not.toContain(`note for ${other}`);
			expect(fs.readFileSync(child(tag), "utf8")).not.toContain(`note for ${other}`);
			// The other session's journal is no selector here.
			const crafted = await second.command(tag, { type: "get_subagent_messages", sessionFile: child(other) });
			expect(crafted.success).toBe(false);
			const dotted = await second.command(tag, {
				type: "get_subagent_messages",
				sessionFile: `${path.dirname(child(tag))}/../${path.basename(path.dirname(child(other)))}/Same.jsonl`,
			});
			expect(dotted.success).toBe(false);
			// The restored subagent is a child of this session's own root, which in a shard is not `main`.
			const frames = await second.prompt(tag, `CALL shard_agent_ref ${JSON.stringify({ id: "Same" })}`);
			const reported = frames.find(
				frame => frame.type === "tool_execution_end" && frame.toolName === "shard_agent_ref",
			);
			const body = ((reported?.result as { content?: { text?: string }[] } | undefined)?.content ?? [])
				.map(part => part.text ?? "")
				.join("");
			const ref = JSON.parse(body) as { parentId: string; sessionFile: string };
			expect(ref.sessionFile).toBe(child(tag));
			expect(ref.parentId).toStartWith("shard:");
		}
	});
});
