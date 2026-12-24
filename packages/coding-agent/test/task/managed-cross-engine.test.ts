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

function scratch(approval: "allow" | "prompt" = "allow", keyOnly = false) {
	const workerRoute = keyOnly ? "lunaroute/deepseek-4.1-flash" : route;
	const home = createShardHome(
		"http://127.0.0.1:1",
		[
			"task:",
			`  perCallModelAllow: ["${workerRoute}"]`,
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
				{ id: "software-engineering", tiers: { B: [keyOnly ? "DeepSeek V4.1 Flash" : "Claude Sonnet 5.5"] } },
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
	const launch = async (
		mode: "rpc-ui" | "rpc-shard",
		endpoint?: string,
		resume?: string,
		resumeFlag: "--resume" | "--session" = "--resume",
	) => {
		const sharded = mode === "rpc-shard";
		const client = new ShardClient(home, {
			mode,
			command: endpoint
				? [
						process.execPath,
						"--no-env-file",
						path.join(import.meta.dir, "../fixtures/managed-cross-engine-worker.ts"),
						endpoint,
						...(keyOnly ? ["--fixture-key-only"] : []),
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
				...(resume ? [resumeFlag, resume] : []),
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
		expect(ready.hostExec).toBe(1);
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
			hostExec: 1,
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
					"isolated",
					"model",
					"rows",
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
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], replaces: ["h1"] }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], continuation: true }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], rebind: true }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], rows: [] }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], rows: [0] }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], rows: [2, 1] }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], rows: [1], model: route }] } },
			{ ...start, params: { ...work, tasks: [{ ...work.tasks[0], isolated: "yes" }] } },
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
						model: JSON.parse(body).model,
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
	it("verifies a pinned flat-rate task without a subscription pool or a per-call config", async () => {
		const { launch } = scratch("allow", true);
		const http = provider();
		const { request, bind, terminal } = await launch("rpc-ui", http.endpoint);
		const model = "lunaroute/deepseek-4.1-flash";
		const { start, handle } = bind("call_flat", {
			context: work.context,
			tasks: [{ ...work.tasks[0]!, model, effort: "low" }],
		}, true);
		expect((await request(start)).success).toBe(true);
		expect(await terminal(handle)).toMatchObject({
			status: "completed",
			results: [{ managed: { state: "verified", served: { route: model, level: "low" } } }],
		});
		expect(http.requests).toHaveLength(1);
	}, 90_000);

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
		const denied = await terminal(pinnedOff.handle);
		expect(denied.status).toBe("failed");
		expect(denied.error).toContain("Managed routing refused");
		expect(denied.error).not.toContain(work.context);
		expect(http.requests).toHaveLength(0);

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

	it("resumes durable root via --session across lease rotation and gates managed_plan_phase / rebind_managed_plan_phase", async () => {
		const { home, sessionDir, launch } = scratch();
		const http = provider();
		const planRel = "README/Plans/098-drill.md";
		const planAbs = path.join(home.launchDir, planRel);
		fs.mkdirSync(path.dirname(planAbs), { recursive: true });
		const planBytes = fs.readFileSync(
			path.join(checkout!, "apps/cli/tests/fixtures/plan-assignments/101-four-column.md"),
			"utf8",
		);
		fs.writeFileSync(planAbs, planBytes);
		const planTextHash = sha256(planBytes);
		const init = Bun.spawnSync(["git", "init", "-q"], { cwd: home.launchDir });
		expect(init.exitCode).toBe(0);
		Bun.spawnSync(["git", "config", "user.email", "test@example.test"], { cwd: home.launchDir });
		Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: home.launchDir });
		Bun.spawnSync(["git", "add", "."], { cwd: home.launchDir });
		const commit = Bun.spawnSync(["git", "commit", "-qm", "seed"], { cwd: home.launchDir });
		expect(commit.exitCode).toBe(0);

		const worker = await launch("rpc-ui", http.endpoint);
		const proofFile = `${worker.sessionFile}.plan-phase.json`;
		const live = worker.row.managedExecution as {
			origin: string;
			generation: string;
			nativeSessionId: string;
			root: string;
			sessionFile: string;
		};
		const writeProof = (override: Record<string, unknown> = {}) =>
			fs.writeFileSync(
				proofFile,
				JSON.stringify({
					canonicalCheckout: fs.realpathSync(home.launchDir),
					planPath: planRel,
					phase: 1,
					planTextHash,
					managedTasks: 2,
					root: worker.root,
					chatId: worker.row.id,
					generation: live.generation,
					nativeSessionId: live.nativeSessionId,
					origin: live.origin,
					...override,
				}),
				{ mode: 0o600 },
			);

		// Missing proof fails closed.
		expect(
			(await worker.request({ type: "managed_plan_phase", action: "begin", planPath: planRel, phase: 1 })).success,
		).toBe(false);

		// Proof missing lease-binding keys fails closed.
		fs.writeFileSync(
			proofFile,
			JSON.stringify({
				canonicalCheckout: fs.realpathSync(home.launchDir),
				planPath: planRel,
				phase: 1,
				planTextHash,
			}),
			{ mode: 0o600 },
		);
		expect(
			(await worker.request({ type: "managed_plan_phase", action: "begin", planPath: planRel, phase: 1 })).success,
		).toBe(false);

		// Wrong planTextHash fails closed.
		writeProof({ planTextHash: "0".repeat(64) });
		expect(
			(await worker.request({ type: "managed_plan_phase", action: "begin", planPath: planRel, phase: 1 })).success,
		).toBe(false);

		// Valid arming proof admits begin, rejects caller rebind on managed_plan_phase, rejects caller Model-Route trailer on commit.
		writeProof();
		expect(
			(
				await worker.request({
					type: "managed_plan_phase",
					action: "begin",
					planPath: planRel,
					phase: 1,
					rebind: true,
				})
			).success,
		).toBe(false);
		const planHandle = sha256(`${worker.root}\0${live.generation}\0call_plan_cancel`);
		const [cancelledPlan, cancelAck] = await Promise.all([
			worker.request({ type: "managed_plan_phase", action: "begin", handle: planHandle, planPath: planRel, phase: 1 }),
			worker.request({ type: "cancel_managed_task", toolCallId: "call_plan_cancel", handle: planHandle }),
		]);
		expect(cancelAck.success || (typeof cancelledPlan.error === "string" && cancelledPlan.error.includes("cancelled"))).toBe(true);
		const begun = await worker.request({ type: "managed_plan_phase", action: "begin", handle: sha256(`${worker.root}\0${live.generation}\0call_plan_ok`), planPath: planRel, phase: 1 });
		expect(begun.success, JSON.stringify(begun)).toBe(true);
		expect(begun.data).toMatchObject({ action: "begin", path: planRel, phase: 1, generation: 1, outstanding: [1] });

		const badTrailer = await worker.request({
			type: "managed_plan_phase",
			action: "commit",
			subject: "feat: drill",
			body: "Model-Route: forged effort=low",
		});
		expect(badTrailer.success).toBe(false);
		expect(badTrailer.error).toMatch(/Model-Route/);

		// Rebind requires confirmPreviousExited: true.
		expect(
			(await worker.request({ type: "rebind_managed_plan_phase", planPath: planRel, phase: 1 })).success,
		).toBe(false);
		const rebound = await worker.request({
			type: "rebind_managed_plan_phase",
			planPath: planRel,
			phase: 1,
			confirmPreviousExited: true,
		});
		expect(rebound.success, JSON.stringify(rebound)).toBe(true);
		expect(rebound.data).toMatchObject({ action: "rebind", path: planRel, phase: 1, generation: 2 });

		// End the bound phase before running an unbound scout batch (the fixture worker only offers low/medium,
		// whereas 101-four-column.md row 1 is Hard/high).
		const ended = await worker.request({ type: "managed_plan_phase", action: "end" });
		expect(ended.success, JSON.stringify(ended)).toBe(true);
		expect(ended.data).toMatchObject({ action: "end", phases: 1 });

		// Run one batch with isolated: false (validating sorted-key digestOf with isolated included), then reopen with --session.
		const batch = worker.bind("call_iso", {
			context: work.context,
			tasks: [{ agent: "scout", solutionSpace: "Read only", task: "Inspect.", isolated: false }],
		});
		expect((await worker.request(batch.start)).success).toBe(true);
		const batchResult = await worker.terminal(batch.handle);
		expect(batchResult.status).toBe("completed");
		const childId = batchResult.results[0]!.id;
		await worker.client.stop();

		// Reopen the exact durable root via --session; verify child transcript and generation 2 survive rotation.
		const reopened = await launch("rpc-ui", http.endpoint, worker.sessionFile, "--session");
		expect(reopened.root).toBe(worker.root);
		const transcript = await reopened.request({ type: "get_subagent_messages", subagentId: childId, fromByte: 0 });
		expect(JSON.stringify(transcript.data)).toContain("Native fixture observation.");
		const resumedBegin = await reopened.request({
			type: "managed_plan_phase",
			action: "begin",
			planPath: planRel,
			phase: 1,
		});
		expect(resumedBegin.success, JSON.stringify(resumedBegin)).toBe(true);
		expect(resumedBegin.data).toMatchObject({ action: "begin", path: planRel, phase: 1, generation: 2 });
		const finalEnd = await reopened.request({ type: "managed_plan_phase", action: "end" });
		expect(finalEnd.success, JSON.stringify(finalEnd)).toBe(true);
		await reopened.client.stop();

		// A forged session file lacking managed-execution is refused under --managed-tasks 2 --session.
		const foreign = path.join(sessionDir, "2026-12-23T00-00-00-000Z_00000000-0000-4000-8000-000000000001.jsonl");
		fs.writeFileSync(
			foreign,
			JSON.stringify({ type: "session", version: 3, id: "00000000-0000-4000-8000-000000000001", timestamp: new Date().toISOString(), cwd: home.launchDir }) + "\n",
			{ mode: 0o600 },
		);
		const badClient = new ShardClient(home, {
			mode: "rpc-ui",
			extraArgs: [
				"--no-lsp",
				"--no-extensions",
				"--no-skills",
				"--no-context-files",
				"--managed-tasks",
				"2",
				"--session-dir",
				sessionDir,
				"--session",
				foreign,
				"--subagent-policy",
				JSON.stringify(["/usr/bin/false", "--protocol", "2"]),
			],
		});
		try {
			expect(await badClient.exited).not.toBe(0);
		} finally {
			badClient.kill();
		}
	}, 90_000);

	it("executes bound plan rows on an execution root with isolated: true", async () => {
		const { home, launch } = scratch();
		const http = provider();
		const planRel = "README/Plans/098-two-row.md";
		const planAbs = path.join(home.launchDir, planRel);
		fs.mkdirSync(path.dirname(planAbs), { recursive: true });
		const planBytes = [
			"# Two-Row Plan",
			"",
			"## Implementation Phases",
			"",
			"### Phase 1: Two Rows",
			"**Difficulty:** Moderate",
			"",
			"| Sub-task | Task | Difficulty | Effort |",
			"| --- | --- | --- | --- |",
			"| Row 1 | software-engineering | Trivial | low |",
			"| Row 2 | software-engineering | Trivial | low |",
			"",
		].join("\n");
		fs.writeFileSync(planAbs, planBytes);
		const planTextHash = sha256(planBytes);
		fs.mkdirSync(path.join(home.launchDir, "src"), { recursive: true });
		fs.writeFileSync(path.join(home.launchDir, "src/a.txt"), "seed\n");
		Bun.spawnSync(["git", "init", "-q"], { cwd: home.launchDir });
		Bun.spawnSync(["git", "config", "user.email", "test@example.test"], { cwd: home.launchDir });
		Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: home.launchDir });
		Bun.spawnSync(["git", "add", "."], { cwd: home.launchDir });
		expect(Bun.spawnSync(["git", "commit", "-qm", "seed"], { cwd: home.launchDir }).exitCode).toBe(0);

		const agentDir = path.join(home.launchDir, ".omp", "agents");
		fs.writeFileSync(
			path.join(agentDir, "task.md"),
			"---\nname: task\ndescription: Scratch writer\ntools: read,write\n---\nReturn the requested observation in plain text.\n",
		);
		const worker = await launch("rpc-ui", http.endpoint);
		const live = worker.row.managedExecution as {
			origin: string;
			root: string;
			generation: string;
			nativeSessionId: string;
		};
		fs.writeFileSync(
			`${worker.sessionFile}.plan-phase.json`,
			JSON.stringify({
				managedTasks: 2,
				origin: live.origin,
				root: worker.root,
				chatId: worker.row.id,
				nativeSessionId: live.nativeSessionId,
				generation: live.generation,
				canonicalCheckout: fs.realpathSync(home.launchDir),
				planPath: planRel,
				phase: 1,
				planTextHash,
			}),
			{ mode: 0o600 },
		);
		const begun = await worker.request({
			type: "managed_plan_phase",
			action: "begin",
			planPath: planRel,
			phase: 1,
		});
		expect(begun.success, JSON.stringify(begun)).toBe(true);
		const row1 = worker.bind("call_row1", {
			context: "Bound phase row 1",
			tasks: [{ agent: "task", solutionSpace: "src/ only", task: "Complete row 1.", rows: [1], isolated: true }],
		});
		expect((await worker.request(row1.start)).success).toBe(true);
		const row1Result = await worker.terminal(row1.handle);
		expect(row1Result.status, JSON.stringify(row1Result)).toBe("completed");
		const row2 = worker.bind("call_row2", {
			context: "Bound phase row 2",
			tasks: [{ agent: "task", solutionSpace: "src/ only", task: "Complete row 2.", rows: [2] }],
		});
		expect((await worker.request(row2.start)).success).toBe(true);
		const row2Result = await worker.terminal(row2.handle);
		expect(row2Result.status, JSON.stringify(row2Result)).toBe("completed");
		await worker.client.stop();
	}, 90_000);
});
