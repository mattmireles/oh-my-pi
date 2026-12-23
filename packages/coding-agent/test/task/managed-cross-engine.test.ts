/** Plan 090: the same host-only admission, native task tool and settlement on both worker transports. */
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { RpcManagedTaskParams, RpcManagedTaskResult } from "../../src/modes/rpc/rpc-types";
import { createShardHome, type Frame, ShardClient } from "../helpers/shard-harness";

const checkout = process.env.BORG_POLICY_CHECKOUT;
const route = "anthropic/claude-sonnet-5-5";
const work: RpcManagedTaskParams = {
	context: "Private scratch context: a/b",
	tasks: [{ agent: "scout", solutionSpace: "Read only", task: "Inspect the scratch fixture." }],
};
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function scratch(approval: "allow" | "prompt" = "allow") {
	const home = createShardHome(
		"http://127.0.0.1:1",
		[
			"task:",
			'  perCallModel: "on"',
			`  perCallModelAllow: ["${route}"]`,
			"  structured: false",
			"  batch: false",
			"  maxRecursionDepth: 1",
			"tools:",
			`  approval: { task: ${approval} }`,
			"advisor:",
			"  enabled: false",
		].join("\n"),
	);
	cleanups.push(home.cleanup);
	const runtime = path.join(home.home, ".borg", "omp");
	const chatId = crypto.randomUUID();
	const sessionDir = path.join(runtime, "sessions", chatId, "managed");
	fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
	const agentDir = path.join(home.launchDir, ".omp", "agents");
	fs.mkdirSync(agentDir, { recursive: true });
	for (const agent of ["scout", "reviewer", "reader"]) {
		fs.writeFileSync(
			path.join(agentDir, `${agent}.md`),
			`---\nname: ${agent}\ndescription: Scratch reader\ntools: read\n---\nReturn the requested observation in plain text.\n`,
		);
	}
	const store = path.join(runtime, "routing.sqlite");
	const overlay = path.join(runtime, "board.json");
	fs.writeFileSync(
		overlay,
		JSON.stringify({
			version: 2,
			tasks: [
				{ id: "software-engineering", tiers: { B: ["Claude Sonnet 5.5"] } },
				{ id: "reviews", boardRevision: "plan-088", tiers: { B: [route] }, efforts: { [route]: "medium" } },
			],
		}),
	);
	const policy = checkout
		? [
				path.join(checkout, "apps/cli/bin/borg"),
				"model",
				"policy",
				"--catalog",
				path.join(checkout, "apps/cli/tests/fixtures/model-preferences.json"),
				"--overlay",
				overlay,
				"--store",
				store,
				"--protocol",
				"2",
			]
		: ["/usr/bin/false", "--protocol", "2"];
	const generation = crypto.randomUUID();
	const nativeSessionId = crypto.randomUUID();
	const index = path.join(runtime, "sessions.json");
	const launch = async (mode: "rpc-ui" | "rpc-shard", endpoint?: string, resume?: string) => {
		const sharded = mode === "rpc-shard";
		const client = new ShardClient(home, {
			mode,
			command: endpoint
				? [
						process.execPath,
						"--no-env-file",
						path.join(import.meta.dir, "../fixtures/managed-cross-engine-worker.ts"),
						endpoint,
					]
				: undefined,
			extraArgs: [
				"--no-lsp",
				"--no-extensions",
				"--no-skills",
				"--no-context-files",
				"--managed-tasks",
				"2",
				"--subagent-policy",
				JSON.stringify(policy),
				...(sharded ? [] : ["--session-dir", sessionDir]),
				...(resume ? ["--resume", resume] : []),
			],
		});
		cleanups.push(() => (client.proc.exitCode === null ? client.stop() : undefined));
		const session = "isolated";
		if (sharded) {
			await client.ready();
			const denied = await client.open("denied", {
				cwd: home.launchDir,
				sessionDir,
				model: { provider: "mock", modelId: "mock-1" },
			});
			expect(denied.success).toBe(false);
			expect((await client.open(session, { cwd: home.launchDir, sessionDir })).success).toBe(true);
		}
		const request = (frame: Record<string, unknown>) =>
			sharded ? client.command(session, frame) : client.request(frame);
		const ready = await client.waitFor(frame => frame.type === "ready" && (!sharded || frame.session === session));
		expect(ready.managedRouting).toBe(2);
		expect(ready.managedTasks).toBe(2);
		const { sessionId: root, sessionFile } = ready;
		if (typeof root !== "string" || typeof sessionFile !== "string")
			throw new Error("Execution ready must identify the native session and journal.");
		expect(root).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
		expect(sessionFile.endsWith(`_${root}.jsonl`)).toBe(true);
		expect(path.dirname(sessionFile)).toBe(sessionDir);
		expect(fs.statSync(sessionFile).mode & 0o777).toBe(0o600);
		const state = (await request({ type: "get_state" })).data as Record<string, unknown>;
		expect(state).toMatchObject({
			managedRouting: 2,
			managedTasks: 2,
			sessionId: root,
			sessionFile,
			messageCount: 0,
			ambientKeysBlocked: true,
		});
		expect(state.model == null).toBe(true);
		const live = { origin: "antigravity", generation, nativeSessionId, root, sessionFile };
		const row = {
			id: chatId,
			cwd: pathToFileURL(home.launchDir).href,
			harnessId: "acp:antigravity",
			acpSessionId: nativeSessionId,
			managedExecution: live,
		};
		const publish = (...rows: object[]) => fs.writeFileSync(index, JSON.stringify(rows), { mode: 0o600 });
		publish(row);
		const bind = (toolCallId: string, params = work, allowChatModelPins = true) => {
			const handle = sha256(`${root}\0${generation}\0${toolCallId}`);
			const binding = `${sessionFile}.managed-${handle}.json`;
			const digest = sha256(
				JSON.stringify(params, [
					"agent",
					"context",
					"effort",
					"model",
					"solutionSpace",
					"task",
					"taskClass",
					"tasks",
				]),
			);
			fs.writeFileSync(
				binding,
				JSON.stringify({
					allowChatModelPins,
					origin: live.origin,
					chatId,
					root,
					generation,
					nativeSessionId,
					turn: "3",
					toolCallId,
					digest,
					managedTasks: 2,
					model: "acp:antigravity/gemini-4-neon",
					authors: [],
				}),
				{ mode: 0o600, flag: "wx" },
			);
			return {
				handle,
				binding,
				start: { type: "start_managed_task", toolCallId, handle, params },
				cancel: { type: "cancel_managed_task", toolCallId, handle },
			};
		};
		const terminal = async (handle: string, after = 0) => {
			const result = await client.waitFor(
				frame =>
					frame.type === "managed_task_result" && frame.handle === handle && client.frames.indexOf(frame) >= after,
			);
			return result as unknown as RpcManagedTaskResult;
		};
		return { client, root, sessionFile, row, publish, request, bind, terminal };
	};
	return { home, store, sessionDir, launch };
}

it("refuses a blocked, unpaired, or legacy v1 execution launch before ready", async () => {
	const { home, sessionDir } = scratch();
	for (const [ver, policy] of [
		["2", ["/usr/bin/false"]],
		["2", { protocol: 2, blocked: "offline" }],
		["1", ["/usr/bin/false", "--protocol", "2"]],
	] as const) {
		const client = new ShardClient(home, {
			mode: "rpc-ui",
			extraArgs: ["--session-dir", sessionDir, "--managed-tasks", ver, "--subagent-policy", JSON.stringify(policy)],
		});
		try {
			expect(await client.exited).not.toBe(0);
			expect(client.frames.some(frame => frame.type === "ready")).toBe(false);
		} finally {
			client.kill();
		}
	}
}, 30_000);

for (const mode of ["rpc-ui", "rpc-shard"] as const) {
	it(`${mode}: no parent model, no admission on stale, widened or forged calls, durable pre-cancellation`, async () => {
		const { launch, store } = scratch();
		const { client, row, publish, bind, request, terminal } = await launch(mode);
		const { handle, start, cancel, binding } = bind("call_guard");
		for (const changed of [
			{ type: "prompt", message: "Never prompt the execution root" },
			{ type: "open_session", sessionDir: "/tmp" },
			{ ...start, toolCallId: "child:call_guard" },
			{ ...start, handle: "0".repeat(64) },
			{ ...start, cwd: "/tmp" },
			{ ...start, params: { ...work, context: "different brief" } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], model: route }] } },
			{ ...start, params: { ...work, tasks: Array(9).fill(work.tasks[0]) } },
			{ ...start, params: { ...work, offers: [] } },
			{ ...start, params: { ...work, tasks: [] } },
		])
			expect((await request(changed)).success).toBe(false);
		for (const rows of [
			[],
			[row, row],
			[{ ...row, acpSessionId: "someone-else" }],
			[{ ...row, managedExecution: { ...row.managedExecution, generation: "stale" } }],
		]) {
			publish(...rows);
			expect((await request(start)).success).toBe(false);
		}
		expect(fs.existsSync(`${binding}.admitted`)).toBe(false);
		publish(row);
		expect((await request(cancel)).success).toBe(true);
		expect((await request(start)).success).toBe(true);
		expect(await terminal(handle)).toMatchObject({ status: "cancelled", results: [] });
		expect(fs.existsSync(store)).toBe(false);
		expect(client.frames.some(frame => frame.type === "subagent_lifecycle")).toBe(false);
	}, 60_000);
}

/** Actual provider adapter and HTTP request boundary, including cancellation while a send is outstanding. */
function provider() {
	const requests: string[] = [];
	const sent = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 404 });
			const body = await request.text();
			requests.push(body);
			if (body.includes("SUSPEND_AT_SEND")) {
				sent.resolve();
				await release.promise;
			}
			const events = [
				{
					type: "message_start",
					message: {
						id: `m${requests.length}`,
						role: "assistant",
						type: "message",
						model: "claude-sonnet-5-5",
						content: [],
						usage: { input_tokens: 4, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "Native fixture observation." },
				},
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
				{ type: "message_stop" },
			];
			return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	cleanups.push(() => {
		release.resolve();
		return server.stop(true);
	});
	return { endpoint: server.url.origin, requests, sent: sent.promise, release };
}

function approval(frame: Frame) {
	return frame.type === "extension_ui_request" && (frame.method === "select" || frame.method === "confirm");
}

describe.skipIf(!checkout)("paired CLI and native worker", () => {
	it("dispatches one batch, pages private reports, and reconciles an ACK lost across restart without a new send", async () => {
		const { launch, store } = scratch();
		const http = provider();
		const worker = await launch("rpc-ui", http.endpoint);
		const { request, bind, client, terminal, sessionFile } = worker;
		const { start, binding, handle } = bind("call_batch", {
			context: work.context,
			tasks: [...work.tasks, { agent: "reader", solutionSpace: "Read only", task: "Check the other fixture." }],
		});
		const ack = await request(start);
		expect(ack).toMatchObject({ success: true, data: { toolCallId: start.toolCallId, handle } });
		expect((await request(start)).data).toEqual(ack.data);
		const result = await terminal(handle);
		expect(result).toMatchObject({
			status: "completed",
			results: [
				{
					index: 0,
					agent: "scout",
					managed: { state: "verified", chosen: { route, level: "low" }, served: { route, level: "low" } },
				},
				{
					index: 1,
					agent: "reader",
					managed: { state: "verified", chosen: { route, level: "medium" }, served: { route, level: "medium" } },
				},
			],
		});
		expect(client.frames.indexOf(ack)).toBeLessThan(client.frames.findIndex(f => f.type === "subagent_lifecycle"));
		for (const item of result.results) {
			expect(item.output).toContain("Native fixture observation.");
			expect(item.managed.usage).toMatchObject({ requests: 1 });
			const started = client.frames.find(
				f =>
					f.type === "subagent_lifecycle" &&
					isRecord(f.payload) &&
					f.payload.id === item.id &&
					f.payload.status === "started",
			);
			expect(started?.payload).toMatchObject({ id: item.id, status: "started", parentToolCallId: handle });
			const transcript = await request({ type: "get_subagent_messages", subagentId: item.id, fromByte: 0 });
			expect(JSON.stringify(transcript.data)).toContain("Native fixture observation.");
		}
		expect(client.frames.some(f => f.type === "subagent_progress")).toBe(true);
		expect((await request({ type: "get_state" })).data).toMatchObject({ messageCount: 0 });
		expect(fs.statSync(`${binding}.admitted`).mode & 0o777).toBe(0o600);
		expect(fs.statSync(`${binding}.result`).mode & 0o777).toBe(0o600);
		expect(fs.readFileSync(sessionFile, "utf8")).not.toContain(work.context);
		const db = new Database(store, { readonly: true });
		try {
			expect(db.query("SELECT call FROM dispatches").all()).toEqual([{ call: handle }]);
			expect(db.query("SELECT item, state FROM holds ORDER BY item").all()).toEqual([
				{ item: "0", state: "spent" },
				{ item: "1", state: "spent" },
			]);
		} finally {
			db.close();
		}
		await client.stop();
		const reopened = await launch("rpc-ui", http.endpoint, sessionFile);
		expect((await reopened.request(start)).data).toEqual(ack.data);
		expect(await reopened.terminal(handle)).toEqual(result);
		fs.unlinkSync(`${binding}.result`);
		const before = reopened.client.frames.length;
		await reopened.request(start);
		expect(await reopened.terminal(handle, before)).toMatchObject({ status: "interrupted", results: [] });
		expect(http.requests).toHaveLength(2);
	}, 90_000);

	it("never sends on owner denial, approval revocation, cancellation or a mixed-batch refusal", async () => {
		const { launch, store } = scratch("prompt");
		const http = provider();
		const { request, bind, terminal, client, publish, row } = await launch("rpc-ui", http.endpoint);
		for (const action of ["deny", "cancel", "revoke", "mixed"]) {
			publish(row);
			const before = client.frames.length;
			const { handle, start, cancel } = bind(
				`call_${action}`,
				action === "mixed"
					? {
							context: work.context,
							tasks: [...work.tasks, { ...work.tasks[0]!, agent: "reviewer" }],
						}
					: work,
			);
			expect((await request(start)).success).toBe(true);
			const card = await client.waitFor(f => approval(f) && client.frames.indexOf(f) >= before);
			if (action === "cancel") expect((await request(cancel)).success).toBe(true);
			if (action === "revoke") publish();
			const option = Array.isArray(card.options) ? card.options[0] : undefined;
			client.send({
				type: "extension_ui_response",
				id: card.id,
				...(action === "deny"
					? { cancelled: true }
					: {
							confirmed: true,
							value: typeof option === "string" ? option : option?.value,
						}),
			});
			const status = action === "cancel" ? "cancelled" : action === "revoke" ? "interrupted" : "failed";
			expect((await terminal(handle)).status).toBe(status);
		}
		expect(http.requests).toEqual([]);
		const db = new Database(store, { readonly: true });
		try {
			expect(db.query("SELECT count(*) AS n FROM dispatches").get()).toEqual({ n: 1 });
			expect(db.query("SELECT count(*) AS n FROM holds").get()).toEqual({ n: 0 });
		} finally {
			db.close();
		}
	}, 60_000);

	it("a shard settles a verified reviewer, then stops a later in-flight send without replacement", async () => {
		const { launch, store } = scratch();
		const http = provider();
		const { request, bind, terminal } = await launch("rpc-shard", http.endpoint);
		const review = bind("call_review", { context: work.context, tasks: [{ ...work.tasks[0]!, agent: "reviewer" }] });
		expect((await request(review.start)).success).toBe(true);
		expect(await terminal(review.handle)).toMatchObject({
			status: "completed",
			results: [{ managed: { state: "verified", class: "reviews", served: { route } } }],
		});
		const next = bind("call_cancel", { context: "SUSPEND_AT_SEND", tasks: work.tasks });
		expect((await request(next.start)).success).toBe(true);
		await Promise.race([
			http.sent,
			terminal(next.handle).then(() => {
				throw new Error("Worker ended before send");
			}),
		]);
		try {
			expect((await request(next.cancel)).success).toBe(true);
		} finally {
			http.release.resolve();
		}
		expect((await terminal(next.handle)).status).toBe("cancelled");
		expect(http.requests).toHaveLength(2);
		const db = new Database(store, { readonly: true });
		try {
			expect(db.query("SELECT state FROM holds WHERE call = ?").all(next.handle)).toEqual([{ state: "spent" }]);
		} finally {
			db.close();
		}
	}, 90_000);

	it("accepts taskClass and model+effort under allowChatModelPins: true, refuses pins when false and rejects taskClass+model", async () => {
		const { launch, store } = scratch();
		const http = provider();
		const { request, bind, terminal } = await launch("rpc-ui", http.endpoint);
		const invalid = bind("call_both", {
			context: work.context,
			tasks: [{ agent: "scout", solutionSpace: "Read only", task: "Check", model: route, taskClass: "design" }],
		});
		expect((await request(invalid.start)).success).toBe(false);

		const pinnedOff = bind(
			"call_pin_off",
			{
				context: work.context,
				tasks: [{ agent: "scout", solutionSpace: "Read only", task: "Check", model: route, effort: "low" }],
			},
			false,
		);
		expect((await request(pinnedOff.start)).success).toBe(true);
		expect((await terminal(pinnedOff.handle)).status).toBe("failed");

		const pinnedOn = bind(
			"call_pin_on",
			{
				context: work.context,
				tasks: [{ agent: "scout", solutionSpace: "Read only", task: "Check", model: route, effort: "low" }],
			},
			true,
		);
		expect((await request(pinnedOn.start)).success).toBe(true);
		expect(await terminal(pinnedOn.handle)).toMatchObject({
			status: "completed",
			results: [{ managed: { state: "verified", served: { route, level: "low" } } }],
		});

		const classed = bind("call_class", {
			context: work.context,
			tasks: [{ agent: "scout", solutionSpace: "Read only", task: "Check", taskClass: "software-engineering" }],
		});
		expect((await request(classed.start)).success).toBe(true);
		expect(await terminal(classed.handle)).toMatchObject({
			status: "completed",
			results: [{ managed: { state: "verified", served: { route } } }],
		});
		expect(fs.existsSync(store)).toBe(true);
	}, 90_000);
});
