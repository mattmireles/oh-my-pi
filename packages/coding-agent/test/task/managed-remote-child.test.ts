/**
 * Borg Plan 080G: one policy-authorized child on another Mac. Two real engine processes in two
 * checkouts of one commit; this file plays only the two hosts between them (placement, the private
 * grant file and frame forwarding), so both ends of `remoteChild: 1` are the product code.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	isRemoteChildOutcome,
	parseRemoteChildGrant,
	parseRemoteChildImages,
	parseRemoteChildPayload,
	REMOTE_CHILD_LIMITS,
	remoteChildDigest,
	type RemoteChildGrant,
	type RemoteChildOutcome,
} from "../../src/modes/rpc/remote-child";
import { type RpcHostExecReply, type RpcHostExecRequest, RpcHostExecBridge } from "../../src/modes/rpc/host-exec";
import type { RpcManagedTaskParams, RpcManagedTaskResult } from "../../src/modes/rpc/rpc-types";
import { AsyncJobManager } from "../../src/async/job-manager";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { judgeServing } from "../../src/task/managed/evidence";
import { finishManagedSpawn, type PreparedManagedSpawn } from "../../src/task/managed/dispatch";
import { ManagedJournal } from "../../src/task/managed/journal";
import { reconcileRemoteChildren, REMOTE_CANCEL_GRACE_MS } from "../../src/task/managed/remote-child";
import { ManagedRoot } from "../../src/task/managed/roots";
import type { ManagedRouteAuthorization } from "../../src/task/managed/types";
import { runRemoteAgent } from "../../src/task/remote-agent";
import { createShardHome, type Frame, ShardClient } from "../helpers/shard-harness";
import { testAgent } from "../helpers/Ucodingagen10";

const ROUTE = "anthropic/claude-sonnet-5-5";
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
	const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...env } = process.env;
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
		cwd,
		env,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** Loopback provider: text by default, one `write` call for `WRITE_FILE`, a held send for `SUSPEND_AT_SEND`. */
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
			const write = body.includes("WRITE_FILE") && !body.includes('"tool_result"');
			const start = {
				type: "message_start",
				message: {
					id: `m${requests.length}`,
					role: "assistant",
					type: "message",
					model: JSON.parse(body).model,
					content: [],
					usage: { input_tokens: 4, output_tokens: 0 },
				},
			};
			const block = write
				? [
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "toolu_1", name: "write", input: {} },
						},
						{
							type: "content_block_delta",
							index: 0,
							delta: {
								type: "input_json_delta",
								partial_json: JSON.stringify({ path: "made.txt", content: "made on the other Mac\n" }),
							},
						},
					]
				: [
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Remote observation." } },
					];
			const events = [
				start,
				...block,
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: write ? "tool_use" : "end_turn" },
					usage: { output_tokens: 4 },
				},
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
	return { endpoint: server.url.origin, requests, sent: sent.promise };
}

/** The policy command: records every operation, grants the first offer at `low`. */
function policyCommand(dir: string) {
	const log = path.join(dir, "policy-ops.jsonl");
	const script = path.join(dir, "policy.js");
	fs.writeFileSync(
		script,
		`const fs = require("node:fs");
const input = JSON.parse(await Bun.stdin.text());
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ ...input, delegation: process.env.BORG_DELEGATION_ID }) + "\\n");
if (input.op === "settle") {
  const state = input.outcome === "refused-pre-spend" ? "released" : input.outcome;
  console.log(JSON.stringify({ protocol: 2, hold: input.hold, state, changed: true }));
} else {
  const decisions = input.items.map(item => {
    const offer = input.agents[item.agent].offers[0];
    const hold = "hold-" + input.call.slice(0, 8) + "-" + item.item;
    return { item: item.item, offer: offer.offer, harness: offer.harness, route: offer.route, level: "low", pool: offer.pool, hold, holds: [hold], class: "software-engineering", tier: "B", reason: "test" };
  });
  console.log(JSON.stringify({ protocol: 2, managedTasks: 2, decisions }));
}`,
	);
	const command = path.join(dir, "policy");
	fs.writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
	return {
		argv: [command, "--protocol", "2"],
		ops: () =>
			fs.existsSync(log)
				? fs
						.readFileSync(log, "utf8")
						.trim()
						.split("\n")
						.map(line => JSON.parse(line) as Record<string, unknown>)
				: [],
	};
}

type Mode = "rpc-ui" | "rpc-shard";

/** One Mac: its own home, account pool key, checkout and execution root. */
async function mac(endpoint: string, mode: Mode, source?: string, env: Record<string, string> = {}) {
	const home = createShardHome(
		"http://127.0.0.1:1",
		[
			"task:",
			`  perCallModelAllow: ["${ROUTE}"]`,
			"  structured: false",
			"  batch: false",
			"  maxRecursionDepth: 1",
			"tools:",
			"  approval: { task: allow, write: allow }",
			"advisor:",
			"  enabled: false",
		].join("\n"),
	);
	cleanups.push(home.cleanup);
	const repo = home.launchDir;
	git(repo, "init", "-q", "-b", "main");
	if (source) {
		git(repo, "fetch", "-q", source, "main");
		git(repo, "reset", "-q", "--hard", "FETCH_HEAD");
	} else {
		const agents = path.join(repo, ".omp", "agents");
		fs.mkdirSync(agents, { recursive: true });
		fs.writeFileSync(
			path.join(agents, "reader.md"),
			"---\nname: reader\ndescription: Scratch reader\ntools: read\n---\nREADER_ROLE_FROM_PARENT\n",
		);
		fs.writeFileSync(
			path.join(agents, "maker.md"),
			"---\nname: maker\ndescription: Writer\ntools: read, write\n---\nMake it.\n",
		);
		fs.writeFileSync(path.join(repo, ".gitignore"), "pool.key\n");
		fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
	}
	const runtime = path.join(home.home, ".borg", "omp");
	const chatId = crypto.randomUUID();
	const sessionDir = path.join(runtime, "sessions", chatId, "managed");
	fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
	const policy = policyCommand(home.home);
	const sharded = mode === "rpc-shard";
	const session = "child";
	const client = new ShardClient(home, {
		mode,
		env,
		command: [
			process.execPath,
			"--no-env-file",
			path.join(import.meta.dir, "../fixtures/managed-cross-engine-worker.ts"),
			endpoint,
			"--fixture-vision",
		],
		extraArgs: [
			"--no-lsp",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			"--managed-tasks",
			"2",
			"--subagent-policy",
			JSON.stringify(policy.argv),
			...(sharded ? [] : ["--session-dir", sessionDir]),
		],
	});
	cleanups.push(() => (client.proc.exitCode === null ? client.stop() : undefined));
	if (sharded) {
		await client.ready();
		const opened = await client.open(session, { cwd: repo, sessionDir });
		if (!opened.success) throw new Error(String(opened.error));
	}
	const request = (frame: Record<string, unknown>) =>
		sharded ? client.command(session, frame) : client.request(frame);
	const send = (frame: Record<string, unknown>) => client.send(sharded ? { ...frame, session } : frame);
	const ready = await client.waitFor(frame => frame.type === "ready" && (!sharded || frame.session === session));
	const state = (await request({ type: "get_state" })).data as Record<string, unknown>;
	const root = String(ready.sessionId);
	const sessionFile = String(ready.sessionFile);

	const nativeSessionId = crypto.randomUUID();
	const generation = crypto.randomUUID();
	fs.writeFileSync(
		path.join(runtime, "sessions.json"),
		JSON.stringify([
			{
				id: chatId,
				cwd: pathToFileURL(repo).href,
				harnessId: "acp:antigravity",
				acpSessionId: nativeSessionId,
				managedExecution: { origin: "antigravity", generation, nativeSessionId, root, sessionFile },
			},
		]),
		{ mode: 0o600 },
	);
	/** Start one bound managed batch, as BorgMac's `ManagedExecutionHost` does. */
	const start = async (
		toolCallId: string,
		tasks: RpcManagedTaskParams["tasks"],
		images: { mimeType: string; data: string }[] = [],
	) => {
		const params = { context: "Shared context.", tasks };
		const handle = sha256(`${root}\0${generation}\0${toolCallId}`);
		const digest = sha256(
			JSON.stringify(params, ["agent", "context", "independent", "isolated", "solutionSpace", "task", "tasks"]),
		);
		fs.writeFileSync(
			`${sessionFile}.managed-${handle}.json`,
			JSON.stringify({
				allowChatModelPins: false,
				origin: "antigravity",
				chatId,
				root,
				generation,
				nativeSessionId,
				turn: "1",
				toolCallId,
				digest,
				managedTasks: 2,
				model: "acp:antigravity/gemini-4-neon",
				authors: [],
				...(images.length > 0
					? { attachments: images.map(image => sha256(Buffer.from(image.data, "base64"))) }
					: {}),
			}),
			{ mode: 0o600 },
		);
		const command = {
			type: "start_managed_task",
			toolCallId,
			handle,
			params,
			...(images.length > 0 ? { attachments: images } : {}),
		};
		const reply = await request(command);
		if (!reply.success) throw new Error(String(reply.error));
		return {
			handle,
			cancel: () => request({ type: "cancel_managed_task", toolCallId, handle }),
			end: client.waitFor(
				frame => frame.type === "managed_task_result" && frame.handle === handle,
			) as unknown as Promise<RpcManagedTaskResult>,
		};
	};
	return { client, ready, state, request, send, root, sessionFile, repo, policy, start };
}

type Mac = Awaited<ReturnType<typeof mac>>;

const HOST = "m2-air";
const REPOSITORY = "borg";
const writeGrant = (target: Mac, grant: string, over: Record<string, unknown> = {}) => {
	const digest = remoteChildDigest(grant);
	fs.writeFileSync(
		`${target.sessionFile}.remote-${digest}.json`,
		JSON.stringify({ digest, grant, host: HOST, repository: REPOSITORY, ...over }),
		{ mode: 0o600 },
	);
	return digest;
};

/** Both hosts: answer placement, write the target's private grant, forward every frame unchanged. */
function connect(
	parent: Mac,
	target: Mac | undefined,
	place?: (frame: Frame) => Record<string, unknown>,
	alter: (outcome: RemoteChildOutcome) => RemoteChildOutcome = outcome => outcome,
) {
	const seen: Frame[] = [];
	const replies = new Map<string, string>();
	const pump = async (client: ShardClient, handle: (frame: Frame) => void) => {
		for (let next = client.frames.length; ; next++) {
			await client.waitFor(() => client.frames.length > next, 180_000);
			handle(client.frames[next]!);
		}
	};
	const reply = (frame: Record<string, unknown>) => parent.send({ type: "host_exec_reply", ...frame });
	// Each pump ends when its engine's stdout does.
	void pump(parent.client, frame => {
		if (frame.type !== "host_exec_request") return;
		seen.push(frame);
		if (frame.op === "inventory") reply({ id: frame.id, state: "offered", capToken: "cap", offers: [] });
		if (frame.op === "place")
			reply({
				id: frame.id,
				state: "placed",
				...(place?.(frame) ?? { placement: "remote", host: HOST, repository: REPOSITORY }),
			});
		if (frame.op === "cancel" && target)
			void target.request({ type: "cancel_remote_child", requestKey: frame.requestKey });
		if (frame.op !== "child" || !target) return;
		const digest = writeGrant(target, String(frame.grant));
		replies.set(digest, String(frame.id));
		const { grant, payload, attachments } = frame;
		void target.request({ type: "start_remote_child", digest, grant, payload, attachments }).then(ack => {
			if (!ack.success)
				reply({
					id: frame.id,
					state: "child_ended",
					digest,
					outcome: { status: "failed", spendPossible: false, error: ack.error },
				});
		});
	}).catch(() => undefined);
	if (target)
		void pump(target.client, frame => {
			const id = replies.get(String(frame.digest));
			if (!id) return;
			const { digest } = frame;
			if (frame.type === "remote_child_result")
				reply({ id, state: "child_ended", digest, outcome: alter(frame.outcome as RemoteChildOutcome) });
			if (frame.type !== "remote_child_event") return;
			if (frame.state === "admitted") reply({ id, state: "child_admitted", digest, admission: frame.admission });
			else reply({ id, state: "child_started", digest, sessionId: frame.sessionId });
		}).catch(() => undefined);
	reply({ id: "boot", state: "enabled", hostExec: 1, remoteChild: 1, capToken: "cap" });
	return { seen, of: (op: string) => seen.filter(frame => frame.op === op) };
}

const reader = (task: string, extra: Partial<RpcManagedTaskParams["tasks"][number]> = {}) => ({
	agent: "reader",
	solutionSpace: "Read only",
	task,
	...extra,
});

describe("two engines", () => {
	for (const [parentMode, targetMode] of [
		["rpc-ui", "rpc-shard"],
		["rpc-shard", "rpc-ui"],
	] as const) {
		it(`${parentMode} → ${targetMode}: runs the granted role, image and edit once, and settles once on the parent`, async () => {
			const http = provider();
			const parent = await mac(http.endpoint, parentMode);
			const target = await mac(http.endpoint, targetMode, parent.repo);
			for (const { ready, state } of [parent, target]) {
				expect(ready.remoteChild).toBe(1);
				expect(state.remoteChild).toBe(1);
			}
			const hosts = connect(parent, target);
			// A definition that exists only on the target must never replace the parent's.
			fs.writeFileSync(path.join(target.repo, "base.txt"), "base\n");
			const image = { mimeType: "image/png", data: PNG.toString("base64") };

			const read = await parent.start("call_read", [reader(`Inspect ${parent.repo}/base.txt`)], [image]);
			const seen = await read.end;
			expect(seen).toMatchObject({
				status: "completed",
				results: [
					{
						agent: "reader",
						output: "Remote observation.",
						managed: { state: "verified", served: { route: ROUTE, level: "low" } },
					},
				],
			});
			expect(http.requests).toHaveLength(1);
			expect(http.requests[0]).toContain("READER_ROLE_FROM_PARENT");
			expect(http.requests[0]).toContain('"type":"image"');
			// The parent's absolute path names the target's checkout there.
			expect(http.requests[0]).not.toContain(`${parent.repo}/base.txt`);
			expect(http.requests[0]).toContain(`${fs.realpathSync(target.repo)}/base.txt`);
			const [sent] = hosts.of("child");
			expect(sent!.attachments).toEqual([image]);
			const grant = parseRemoteChildGrant(sent!.grant, sent!.digest)!;
			expect(grant).toMatchObject({
				generation: 1,
				root: parent.root,
				call: read.handle,
				item: "0",
				attempt: 1,
				host: HOST,
				repository: REPOSITORY,
				base: git(parent.repo, "rev-parse", "HEAD"),
				tools: ["read"],
				readOnly: true,
				route: ROUTE,
				level: "low",
				attachments: [{ mime: "image/png", bytes: PNG.byteLength, sha256: sha256(PNG) }],
			});
			// Neither the parent's account token nor its reservation leaves the Mac.
			const dispatch = parent.policy.ops().find(op => op.op === "dispatch")!;
			expect(JSON.stringify(sent)).not.toContain(JSON.stringify(dispatch).match(/"pool":"([^"]+)"/)![1]!);
			expect(target.policy.ops()).toEqual([]);
			expect(parent.policy.ops().filter(op => op.op === "settle" && op.outcome !== "live")).toMatchObject([
				{ outcome: "spent" },
			]);

			// The same worker holds one child: a write needs a fresh one, as each start gets its own chat.
			const second = await mac(http.endpoint, targetMode, parent.repo);
			const writeParent = await mac(http.endpoint, parentMode, parent.repo);
			connect(writeParent, second);
			const write = await writeParent.start("call_write", [
				{ agent: "maker", solutionSpace: "One file", task: "WRITE_FILE made.txt", isolated: true },
			]);
			expect(await write.end).toMatchObject({ status: "completed", results: [{ managed: { state: "verified" } }] });
			expect(fs.readFileSync(path.join(writeParent.repo, "made.txt"), "utf8")).toBe("made on the other Mac\n");
			expect(git(writeParent.repo, "worktree", "list").split("\n")).toHaveLength(1);
			expect(git(writeParent.repo, "rev-parse", "HEAD")).toBe(git(parent.repo, "rev-parse", "HEAD"));
		}, 180_000);
	}

	it("keeps an edit out of the parent's checkout when the evidence names another effort", async () => {
		const http = provider();
		const parent = await mac(http.endpoint, "rpc-ui");
		const target = await mac(http.endpoint, "rpc-shard", parent.repo);
		const hosts = connect(parent, target, undefined, outcome => ({
			...outcome,
			served: { ...outcome.served!, level: "high" },
		}));
		const write = await parent.start("call_write", [
			{ agent: "maker", solutionSpace: "One file", task: "WRITE_FILE made.txt", isolated: true },
		]);
		expect(await write.end).toMatchObject({
			status: "failed",
			results: [{ exitCode: 1, managed: { state: "unverified", served: { level: "high" } } }],
		});
		expect(fs.readFileSync(path.join(target.repo, "made.txt"), "utf8")).toBe("made on the other Mac\n");
		expect(fs.existsSync(path.join(parent.repo, "made.txt"))).toBe(false);
		expect(hosts.of("child")).toHaveLength(1);
		expect(parent.policy.ops().filter(op => op.op === "settle" && op.outcome !== "live")).toMatchObject([
			{ outcome: "spent" },
		]);
	}, 120_000);

	it("keeps children that need this checkout local, and places one declared independent at the commit", async () => {
		const http = provider();
		const parent = await mac(http.endpoint, "rpc-ui");
		const target = await mac(http.endpoint, "rpc-ui", parent.repo);
		const hosts = connect(parent, target);
		fs.writeFileSync(path.join(parent.repo, "unsaved.txt"), "only here\n");
		const outside = path.join(path.dirname(parent.repo), "note.txt");
		fs.writeFileSync(outside, "local input");

		const batch = await parent.start("call_mixed", [
			reader("Read unsaved.txt"),
			{ agent: "maker", solutionSpace: "One file", task: "Edit this tree", independent: true },
			reader("Read local://notes.md", { independent: true }),
			reader(`Read ${outside}`, { independent: true }),
			reader("Read base.txt at the commit", { independent: true }),
		]);
		expect((await batch.end).status).toBe("completed");
		expect(hosts.of("place").map(frame => frame.item)).toEqual(["4"]);
		expect(hosts.of("child")).toHaveLength(1);
		expect(fs.existsSync(path.join(target.repo, "unsaved.txt"))).toBe(false);
	}, 120_000);

	it("never sends when the host refuses, and stays local without the capability", async () => {
		const http = provider();
		const parent = await mac(http.endpoint, "rpc-ui");
		connect(parent, undefined, () => ({ placement: "refused", error: "no ready Mac" }));
		const refused = await parent.start("call_refused", [reader("Read base.txt")]);
		expect((await refused.end).status).toBe("failed");
		expect(http.requests).toEqual([]);
		expect(parent.policy.ops().filter(op => op.op === "settle")).toMatchObject([{ outcome: "refused-pre-spend" }]);

		// An older host never names remoteChild: the same work runs here, managed as before.
		parent.send({ type: "host_exec_reply", id: "old", state: "enabled", hostExec: 1, capToken: "old" });
		const local = await parent.start("call_local", [reader("Read base.txt")]);
		expect(await local.end).toMatchObject({ status: "completed", results: [{ managed: { state: "verified" } }] });
	}, 120_000);

	it("cancels an in-flight remote send, and reports a lost child as interrupted without a replacement", async () => {
		const http = provider();
		const parent = await mac(http.endpoint, "rpc-ui");
		const target = await mac(http.endpoint, "rpc-ui", parent.repo);
		connect(parent, target);
		const held = await parent.start("call_cancel", [reader("SUSPEND_AT_SEND")]);
		await http.sent;
		await held.cancel();
		expect((await held.end).status).toBe("cancelled");
		const end = await target.client.waitFor(frame => frame.type === "remote_child_result");
		expect(end.outcome).toMatchObject({ status: "cancelled", spendPossible: true });
		expect(http.requests).toHaveLength(1);

		const lostParent = await mac(http.endpoint, "rpc-ui", parent.repo);
		const lostHosts = connect(lostParent, undefined);
		const lost = await lostParent.start("call_lost", [reader("Read base.txt")]);
		await lostParent.client.waitFor(frame => frame.type === "host_exec_request" && frame.op === "child");
		// The host reconnects without knowing what became of the child.
		lostParent.send({
			type: "host_exec_reply",
			id: "b2",
			state: "enabled",
			hostExec: 1,
			remoteChild: 1,
			capToken: "cap2",
		});
		const ask = await lostParent.client.waitFor(
			frame => frame.type === "host_exec_request" && frame.op === "reconcile",
		);
		const unknown = { status: "unconfirmed", spendPossible: true };
		lostParent.send({
			type: "host_exec_reply",
			id: ask.id,
			state: "child_ended",
			digest: ask.digest,
			outcome: unknown,
		});
		expect((await lost.end).status).toBe("interrupted");
		expect(lostHosts.of("child")).toHaveLength(1);
		expect(lostParent.policy.ops().filter(op => op.op === "settle" && op.outcome !== "live")).toMatchObject([
			{ outcome: "spent" },
		]);
	}, 120_000);

	it("refuses every start that is not the exact grant its host accepted, then replays and revives without rerunning", async () => {
		const http = provider();
		const target = await mac(http.endpoint, "rpc-ui");
		const base = git(target.repo, "rev-parse", "HEAD");
		const payloadFor = (assignment: string) =>
			JSON.stringify({
				agent: { name: "reader", description: "", systemPrompt: "Read.", source: "project" },
				assignment,
				sourceRoots: ["/parent/repo"],
				enableLsp: false,
			});
		const issue = (over: Partial<RemoteChildGrant> = {}, assignment = "Read base.txt") => {
			const payload = payloadFor(assignment);
			const grant: RemoteChildGrant = {
				v: 1,
				requestKey: "11111111-1111-4111-8111-111111111111",
				generation: 1,
				root: "parent-root",
				call: "call_1",
				item: "0",
				attempt: 1,
				childId: "Reader",
				agent: "reader",
				host: HOST,
				repository: REPOSITORY,
				base,
				subdir: "",
				harness: "omp",
				route: ROUTE,
				level: "low",
				tools: ["read"],
				readOnly: true,
				writePolicy: "read-write",
				expiresAt: Date.now() + 60_000,
				payload: remoteChildDigest(payload),
				attachments: [],
				...over,
			};
			const bytes = JSON.stringify(grant);
			return {
				type: "start_remote_child",
				digest: remoteChildDigest(bytes),
				grant: bytes,
				payload,
				attachments: [],
			};
		};
		const refused = async (frame: ReturnType<typeof issue>) =>
			expect((await target.request(frame)).success).toBe(false);
		const outcomeOf = async (digest: string, after = 0) =>
			(
				await target.client.waitFor(
					frame =>
						frame.type === "remote_child_result" &&
						frame.digest === digest &&
						target.client.frames.indexOf(frame) >= after,
				)
			).outcome as RemoteChildOutcome;

		const good = issue();
		await refused(good); // no host binding
		writeGrant(target, good.grant, { host: "another-mac" });
		await refused(good);
		writeGrant(target, good.grant, { repository: "another-repo" });
		await refused(good);
		writeGrant(target, good.grant);
		await refused({ ...good, digest: "0".repeat(64) });
		await refused({ ...good, payload: payloadFor("Read something else") });
		for (const over of [
			{ expiresAt: Date.now() - 1 },
			{ expiresAt: Date.now() + REMOTE_CHILD_LIMITS.admissionMs * 2 },
			{ generation: 2 },
			{ tools: ["read", "bash"] },
			{ writePolicy: "read-only-strict" as const },
			{ agent: "computer-use" },
			{ route: "acp:antigravity/gemini-helium" },
		]) {
			const bad = issue(over);
			writeGrant(target, bad.grant);
			await refused(bad);
		}
		expect(http.requests).toEqual([]);

		expect((await target.request(good)).success).toBe(true);
		expect(await outcomeOf(good.digest)).toMatchObject({
			status: "completed",
			spendPossible: true,
			admission: { route: ROUTE, level: "low" },
			served: { route: ROUTE, level: "low", isFallback: false },
		});
		expect(http.requests).toHaveLength(1);
		// A repeated start answers from the record.
		const before = target.client.frames.length;
		expect((await target.request(good)).success).toBe(true);
		expect((await outcomeOf(good.digest, before)).status).toBe("completed");
		expect(http.requests).toHaveLength(1);

		for (const over of [{ generation: 3 }, { generation: 2, level: "medium" }, { generation: 2, childId: "Other" }]) {
			const bad = issue(over);
			writeGrant(target, bad.grant);
			await refused(bad);
		}
		const again = issue({ generation: 2 }, "And one more thing: SECOND_TURN");
		writeGrant(target, again.grant);
		expect((await target.request(again)).success).toBe(true);
		const revived = await outcomeOf(again.digest);
		expect(revived).toMatchObject({ status: "completed", spendPossible: true, output: "Remote observation." });
		expect(http.requests).toHaveLength(2);
		// The revived turn continues the child's own conversation.
		expect(http.requests[1]).toContain("Read base.txt");
		expect(http.requests[1]).toContain("SECOND_TURN");

		await target.request({ type: "cancel_remote_child", requestKey: "11111111-1111-4111-8111-111111111111" });
		const late = issue({ generation: 3 });
		writeGrant(target, late.grant);
		await refused(late);
		expect(target.policy.ops()).toEqual([]);
	}, 120_000);

	it("refuses a worktree off the granted commit or without a live offer before any request", async () => {
		const http = provider();
		for (const [over, message] of [
			[{ base: "a".repeat(40) }, "clean checkout"],
			[{ route: "openai-codex/gpt-6.2-sol" }, "no live offer"],
			[{ level: "max" }, "no live offer"],
			[{ subdir: "packages/x" }, "granted directory"],
		] as const) {
			const target = await mac(http.endpoint, "rpc-ui");
			const payload = JSON.stringify({
				agent: { name: "reader", description: "", systemPrompt: "Read.", source: "project" },
				assignment: "Read base.txt",
				sourceRoots: ["/parent/repo"],
				enableLsp: false,
			});
			const grant = JSON.stringify({
				v: 1,
				requestKey: crypto.randomUUID(),
				generation: 1,
				root: "parent-root",
				call: "call_1",
				item: "0",
				attempt: 1,
				childId: "Reader",
				agent: "reader",
				host: HOST,
				repository: REPOSITORY,
				base: git(target.repo, "rev-parse", "HEAD"),
				subdir: "",
				harness: "omp",
				route: ROUTE,
				level: "low",
				tools: ["read"],
				readOnly: true,
				writePolicy: "read-write",
				expiresAt: Date.now() + 60_000,
				payload: remoteChildDigest(payload),
				attachments: [],
				...over,
			});
			const digest = writeGrant(target, grant);
			await target.request({ type: "start_remote_child", digest, grant, payload, attachments: [] });
			const end = await target.client.waitFor(frame => frame.type === "remote_child_result");
			expect(end.outcome).toMatchObject({ status: "failed", spendPossible: false });
			expect((end.outcome as RemoteChildOutcome).error).toContain(message);
		}
		expect(http.requests).toEqual([]);
	}, 180_000);

	it("carries the launch's delegation scope to every policy operation and reads it back", async () => {
		const http = provider();
		const scope = {
			BORG_DELEGATION_ID: "del-1",
			BORG_DELEGATION_DIGEST: "d".repeat(64),
			BORG_DELEGATION_HOST: HOST,
			BORG_DELEGATION_REVIEW_MODE: "hardcore",
		};
		const worker = await mac(http.endpoint, "rpc-ui", undefined, scope);
		const readback = { id: "del-1", digest: "d".repeat(64), host: HOST, reviewMode: "hardcore" };
		expect(worker.ready.delegation).toEqual(readback);
		expect(worker.state.delegation).toEqual(readback);
		await (
			await worker.start("call_scope", [reader("Read base.txt")])
		).end;
		expect(worker.policy.ops().length).toBeGreaterThan(0);
		expect(worker.policy.ops().every(op => op.delegation === "del-1")).toBe(true);
	}, 60_000);
});

describe("wire and evidence", () => {
	const payload = JSON.stringify({
		agent: { name: "reader", description: "", systemPrompt: "", source: "user" },
		assignment: "",
		sourceRoots: ["/w"],
		enableLsp: false,
	});
	const attachment = { mime: "image/png", bytes: PNG.byteLength, sha256: sha256(PNG) };
	const valid = {
		v: 1,
		requestKey: crypto.randomUUID(),
		generation: 1,
		root: "r",
		call: "c",
		item: "0",
		attempt: 1,
		childId: "Child",
		agent: "reader",
		host: HOST,
		repository: REPOSITORY,
		base: "a".repeat(40),
		subdir: "packages/app",
		harness: "omp",
		route: ROUTE,
		tools: null,
		readOnly: false,
		writePolicy: "read-write",
		expiresAt: 1,
		payload: sha256(payload),
		attachments: [attachment],
	};
	const parse = (value: unknown) => {
		const bytes = JSON.stringify(value);
		return parseRemoteChildGrant(bytes, sha256(bytes));
	};

	it("accepts only the closed grant shape and the exact bytes it names", () => {
		const grant = parse(valid)!;
		expect(grant).toBeDefined();
		// An image alone is a complete assignment; without it an empty one is not.
		expect(parseRemoteChildPayload(payload, grant)).toBeDefined();
		expect(parseRemoteChildPayload(payload, parse({ ...valid, attachments: [] })!)).toBeUndefined();
		const image = { mimeType: "image/png", data: PNG.toString("base64") };
		expect(parseRemoteChildImages([image], grant)).toEqual([image]);
		const altered = Buffer.from(PNG);
		altered[altered.length - 1]! ^= 1;
		expect(parseRemoteChildImages([{ ...image, data: altered.toString("base64") }], grant)).toBeUndefined();
		expect(parseRemoteChildImages([], grant)).toBeUndefined();
		for (const bad of [
			{ ...valid, extra: true },
			{ ...valid, subdir: "../other" },
			{ ...valid, base: "HEAD" },
			{ ...valid, attempt: 1.5 },
			{ ...valid, route: "acp:antigravity/x" },
			{ ...valid, writePolicy: "read-only-strict" },
			{ ...valid, attachments: Array(REMOTE_CHILD_LIMITS.attachments + 1).fill(attachment) },
			{ ...valid, call: "c".repeat(REMOTE_CHILD_LIMITS.grantBytes) },
		])
			expect(parse(bad)).toBeUndefined();
	});

	it("carries every name its producers make, within the bounds the relay and BorgMac share", () => {
		const long = (length: number) => "d/".repeat(length / 2 - 1) + "dd";
		for (const [field, good, bad] of [
			["root", ["a:b", "r".repeat(256)], ["", "r".repeat(257), "a b"]],
			["host", ["m2-air.local", "h".repeat(128)], ["h".repeat(129), "m2:air", "-mac"]],
			["repository", [".github", "r".repeat(100)], ["r".repeat(101), "a:b", "..", "..."]],
			["childId", ["_notes-2", "-x", "c".repeat(128)], [".hidden", "..", "a/b", "c".repeat(129)]],
			["agent", ["Code Reviewer", "réviseur", "a".repeat(128)], ["", "a\0", "a".repeat(129)]],
			["subdir", ["", "my app/é", ".github", long(4096)], ["a\nb", "a\\b", "a//b", "a/", "./a", long(4098)]],
		] as const) {
			for (const value of good) expect(parse({ ...valid, [field]: value })?.[field], `${field} ${value}`).toBe(value);
			for (const value of bad) expect(parse({ ...valid, [field]: value }), `${field} ${value}`).toBeUndefined();
		}
		const nested = (relativePath: string) =>
			isRemoteChildOutcome({
				status: "completed",
				spendPossible: true,
				nestedPatches: [{ relativePath, patch: "" }],
			});
		expect([nested("vendor/my lib"), nested(long(4096))]).toEqual([true, true]);
		expect([nested(""), nested("../x"), nested("a\tb"), nested(long(4098))]).toEqual([false, false, false, false]);
	});

	const authorization = (pool?: string | null): ManagedRouteAuthorization => ({
		kind: "route",
		protocol: 2,
		harness: "omp",
		offer: "o",
		root: "r",
		cwd: "/w",
		call: "c",
		item: "0",
		attempt: 1,
		agent: "reader",
		route: ROUTE,
		level: "low",
		pool: "parent-pool",
		holds: ["h"],
		remote: {
			requestKey: "k",
			host: HOST,
			repository: REPOSITORY,
			base: "a".repeat(40),
			subdir: "",
			repoRoots: ["/w"],
			...(pool === undefined ? {} : { pool }),
		},
	});

	it("judges service against the pool the target proved, never the parent's", () => {
		const result = (pool: string) => ({
			exitCode: 0,
			output: "ok",
			managedEvidence: { sessionId: "s", served: { route: ROUTE, level: "low", pool, isFallback: false } },
		});
		expect(judgeServing(authorization("target-pool"), result("target-pool")).state).toBe("verified");
		expect(judgeServing(authorization("target-pool"), result("parent-pool")).state).toBe("unverified");
		expect(judgeServing(authorization(), result("target-pool")).state).toBe("unverified");
		expect(judgeServing(authorization("t"), { exitCode: 1, aborted: true, unconfirmed: true }).state).toBe(
			"unverified",
		);
	});

	it("frees a lost plan row only on proof bound to the grant it sent", async () => {
		const entries: unknown[] = [];
		const store = {
			appendCustomEntry: (customType: string, data?: unknown) => {
				entries.push({ type: "custom", customType, data: structuredClone(data) });
				return "e";
			},
			getEntries: () => entries,
		};
		const journal = new ManagedJournal(store);
		journal.bind(binding);
		const attempt = journal.beginAttempt({
			binding,
			rows: [1],
			call: "c",
			item: "0",
			authorization: authorization(),
		});
		await journal.sendRemote(attempt.id, { requestKey: "k", digest: "g1", host: HOST });

		// A restart folds the same transcript: the row stays claimed.
		const root = new ManagedRoot(["/usr/bin/false", "--protocol", "2"]);
		root.attachSession(store);
		expect(root.unclaimedRows(binding)).toEqual([]);
		const answers: RemoteChildOutcome[] = [
			{ status: "unconfirmed", spendPossible: true },
			{ status: "completed", spendPossible: true, sessionId: "s" },
		];
		const asked: string[] = [];
		const settled: boolean[] = [];
		root.hostExec = {
			isEnabled: true,
			remote: {
				reconcile: async (key: string, digest: string) => (asked.push(`${key}:${digest}`), answers.shift()!),
			},
		} as never;
		const settle = async (_attempt: unknown, spend: boolean) => void settled.push(spend);
		await reconcileRemoteChildren(root, settle);
		expect(root.unclaimedRows(binding)).toEqual([]);
		expect(root.journal.recoverRemote(attempt.id, "another-grant", "x")).toBe(false);
		await reconcileRemoteChildren(root, settle);
		expect(asked).toEqual(["k:g1", "k:g1"]);
		expect(settled).toEqual([true]);
		expect(root.unclaimedRows(binding)).toEqual([1]);
		// The recovered result is not coverage.
		expect(root.journal.coverage(binding).ok).toBe(false);
	});

	const patchOf = (file: string) =>
		`diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${file}\n`;
	const binding = { cwd: "/w", path: "p.md", phase: 1, digest: "d", generation: 1, ordinals: [1] };

	/** One isolated writer on a scripted other Mac, whose turns end as `end` answers in order. */
	async function maker(end: (turn: number) => Partial<RemoteChildOutcome> | Promise<Partial<RemoteChildOutcome>>) {
		const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-remote-follow-")));
		cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
		const nested = path.join(repo, "nested");
		for (const dir of [repo, nested]) {
			fs.mkdirSync(dir, { recursive: true });
			git(dir, "init", "-q", "-b", "main");
			git(dir, "config", "user.name", "t");
			git(dir, "config", "user.email", "t@example.test");
			fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
			if (dir === repo) fs.writeFileSync(path.join(dir, ".gitignore"), "nested/\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", "base");
		}
		const artifactsDir = path.join(repo, ".git", "artifacts");
		fs.mkdirSync(artifactsDir);
		const policy = policyCommand(path.join(repo, ".git"));
		const root = new ManagedRoot(policy.argv);
		root.attach(() => "root-follow-up");
		cleanups.push(() => root.detach());
		const grants: RemoteChildGrant[] = [];
		const cancelled: string[] = [];
		root.hostExec = {
			isEnabled: true,
			remote: {
				child: async (params: { grant: string; digest: string }, onEvent: (frame: object) => void) => {
					grants.push(parseRemoteChildGrant(params.grant, params.digest)!);
					onEvent({ state: "child_admitted", admission: { route: ROUTE, level: "low", pool: "target" } });
					onEvent({ state: "child_started", sessionId: "native" });
					const served = { route: ROUTE, level: "low", pool: "target", isFallback: false };
					const ended = await end(grants.length);
					return { status: "completed", spendPossible: true, sessionId: "native", served, ...ended };
				},
				reconcile: async () => ({ status: "unconfirmed", spendPossible: true }),
			},
			cancel: (key: string) => void cancelled.push(key),
		} as never;
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		cleanups.push(() => jobs.dispose());
		const agent = { ...testAgent("maker"), tools: ["read", "write"], source: "bundled" as const };
		const request = { session: { cwd: repo, asyncJobManager: jobs }, invocationKind: "task", assignment: "Make one" };
		const policyOf = {
			agentName: "maker",
			agent,
			effectiveAgent: agent,
			schema: { source: "none", mode: "permissive" },
			isIsolated: true,
			applyChanges: true,
			mergeMode: "patch",
			enableLsp: false,
		};
		const id = `Maker${crypto.randomUUID().slice(0, 6)}`;
		const granted = { ...authorization(), agent: "maker" };
		granted.remote = { ...granted.remote!, requestKey: crypto.randomUUID(), repoRoots: [repo] };
		let spent = 0;
		const run = (signal?: AbortSignal) =>
			runRemoteAgent({
				turn: {
					root,
					authorization: granted,
					request,
					policy: policyOf,
					options: {
						cwd: repo,
						agent,
						task: "Make one",
						index: 0,
						id,
						artifactsDir,
						signal,
						onFirstChatDispatch: () => spent++,
					},
				} as never,
				reauthorize: async ({ call }) => ({ ...granted, call, holds: [`hold-${call}`] }),
			});
		const send = async (body: string) => (await IrcBus.global().send({ from: "Main", to: id, body })).outcome;
		const message = async (body: string) => {
			expect(await send(body)).toBe("injected");
			const job = jobs.getRunningJobs()[0]!;
			expect(await send("too early")).toBe("failed");
			await job.promise;
			return jobs.getJob(job.id)!;
		};
		const exists = (file: string) => fs.existsSync(path.join(repo, file));
		return { root, policy, granted, grants, cancelled, jobs, id, run, send, message, exists, spent: () => spent };
	}

	it("starts one more turn from a direct message, under a newer grant, and merges what it changed", async () => {
		const outcomes: Partial<RemoteChildOutcome>[] = [
			{ output: "first", patch: patchOf("one.txt") },
			{
				output: "second",
				patch: patchOf("two.txt"),
				nestedPatches: [{ relativePath: "nested", patch: patchOf("inner.txt") }],
			},
			{ status: "unconfirmed", error: "link lost" },
		];
		const child = await maker(turn => outcomes[turn - 1]!);
		const { id, granted } = child;
		const first = await child.run();
		expect(first).toMatchObject({ exitCode: 0, output: "first", hasRootChanges: true });
		expect(first.unverified).toBeUndefined();
		expect(child.spent()).toBe(1);
		expect(AgentRegistry.global().get(id)).toMatchObject({ status: "idle", runsElsewhere: true });

		expect((await child.message("Make two")).status).toBe("completed");
		expect([child.exists("two.txt"), child.exists("nested/inner.txt")]).toEqual([true, true]);
		expect(child.grants.map(grant => [grant.generation, grant.requestKey, grant.childId])).toEqual([
			[1, granted.remote!.requestKey, id],
			[2, granted.remote!.requestKey, id],
		]);
		expect(child.cancelled).toEqual([]);

		// A turn whose end is unknown may still run: the child takes nothing more.
		expect((await child.message("Make three")).status).toBe("failed");
		expect(await child.send("again")).toBe("failed");
		expect(child.policy.ops().map(op => op.outcome)).toEqual(["spent", "spent"]);
	});

	const served = { route: ROUTE, level: "low", pool: "target", isFallback: false };
	for (const [name, wrong] of [
		["another effort", { served: { ...served, level: "high" } }],
		["another subscription", { served: { ...served, pool: "other" } }],
		["no serving evidence", { served: null }],
		["another session", { sessionId: "someone-else" }],
	] as [string, Partial<RemoteChildOutcome>][]) {
		it(`neither applies nor revives a turn that ended with ${name}`, async () => {
			const changes = {
				patch: patchOf("two.txt"),
				nestedPatches: [{ relativePath: "nested", patch: patchOf("in.txt") }],
			};
			const first = await maker(() => ({ ...wrong, ...changes }));
			const result = await first.run();
			expect(result).toMatchObject({ exitCode: 1, unverified: true, hasRootChanges: true });
			expect(judgeServing(first.granted, result).state).toBe("unverified");
			expect(await first.send("again")).toBe("failed");

			const child = await maker(turn => (turn === 1 ? { output: "first" } : { ...wrong, ...changes }));
			expect((await child.run()).exitCode).toBe(0);
			expect((await child.message("Make two")).status).toBe("failed");
			expect([child.exists("two.txt"), child.exists("nested/in.txt")]).toEqual([false, false]);
			// What it changed never reached the parent, so no later turn may build on it.
			expect(await child.send("again")).toBe("failed");
			expect(child.grants).toHaveLength(2);
			expect(child.policy.ops().map(op => op.outcome)).toEqual(["spent"]);
		});
	}

	it("discards work that completed after its caller stopped", async () => {
		const stop = new AbortController();
		const first = await maker(() => {
			stop.abort();
			return { patch: patchOf("one.txt") };
		});
		expect(await first.run(stop.signal)).toMatchObject({ exitCode: 1, aborted: true });
		expect(await first.send("again")).toBe("failed");

		const end = Promise.withResolvers<Partial<RemoteChildOutcome>>();
		const child = await maker(turn => (turn === 1 ? {} : end.promise));
		await child.run();
		expect(await child.send("Make two")).toBe("injected");
		const job = child.jobs.getRunningJobs()[0]!;
		while (child.grants.length < 2) await Bun.sleep(1);
		child.jobs.cancel(job.id);
		end.resolve({ patch: patchOf("two.txt") });
		await job.promise;
		expect(child.exists("two.txt")).toBe(false);
		expect(await child.send("again")).toBe("failed");
		expect(child.policy.ops().map(op => op.outcome)).toEqual(["spent"]);
	});

	it("discards the result of an attempt its phase already ended", async () => {
		const child = await maker(() => {
			child.root.journal.endPhase(binding);
			return { patch: patchOf("one.txt") };
		});
		child.root.bindPhase(binding, []);
		child.granted.journalAttempt = child.root.journal.beginAttempt({
			binding,
			rows: [1],
			call: "c",
			item: "0",
			authorization: child.granted,
		}).id;
		expect(await child.run()).toMatchObject({ exitCode: 1, aborted: true });
	});

	for (const [why, interrupt, ended] of [
		["its caller stops", (_root, stop) => stop.abort(), "cancelled"],
		["the host disconnects", root => void (root.hostExec = undefined), "failed"],
	] as [string, (root: ManagedRoot, stop: AbortController) => void, string][]) {
		it(`sends nothing when ${why} while the grant is being journaled, and frees its row unspent`, async () => {
			const child = await maker(() => ({ output: "should never run" }));
			const { root, granted } = child;
			const stop = new AbortController();
			root.attachSession({
				appendCustomEntry: () => "e",
				getEntries: () => [],
				flush: async () => interrupt(root, stop),
			});
			root.bindPhase(binding, []);
			const bound = root.bindings.get(binding.cwd)!;
			const releaseRows = root.claimRows(bound, [[1]]) as () => void;
			const attempt = root.journal.beginAttempt({
				binding: bound,
				rows: [1],
				call: "c",
				item: "0",
				authorization: granted,
			});
			granted.journalAttempt = attempt.id;
			const result = await child.run(stop.signal);
			expect(result).toMatchObject({ exitCode: 1, requests: 0 });
			expect([result.aborted, result.unconfirmed]).toEqual([ended === "cancelled" ? true : undefined, undefined]);
			expect([child.grants.length, child.spent()]).toEqual([0, 0]);
			// The host still holds the placement; a disconnected one is not there to be told.
			expect(child.cancelled).toEqual(ended === "cancelled" ? [granted.remote!.requestKey] : []);

			const prepared = { root, authorization: granted, attempt, releaseRows } as unknown as PreparedManagedSpawn;
			const block = await finishManagedSpawn(prepared, { spendPossible: child.spent() > 0, result });
			expect(block?.state).toBe(ended as never);
			expect(root.journal.attempt(attempt.id)).toMatchObject({ state: ended, spent: false });
			expect(root.journal.unconfirmedRemotes()).toEqual([]);
			expect(root.unclaimedRows(bound)).toEqual([1]);
			expect(child.policy.ops().map(op => op.outcome)).toEqual(["refused-pre-spend"]);
		});
	}

	for (const order of ["after", "before"] as const) {
		it(`an end arriving past the cancel grace, ${order} the call settled, only frees its own attempt`, async () => {
			const end = Promise.withResolvers<Partial<RemoteChildOutcome>>();
			const sent = Promise.withResolvers<void>();
			const child = await maker(() => (sent.resolve(), end.promise));
			const { root, granted } = child;
			root.bindPhase({ ...binding, ordinals: [1, 2] }, []);
			const bound = root.bindings.get(binding.cwd)!;
			const release = root.claimRows(bound, [[1], [2]]) as () => void;
			expect(root.unclaimedRows(bound)).toEqual([]);
			const [attempt, other] = [1, 2].map(row =>
				root.journal.beginAttempt({
					binding: bound,
					rows: [row],
					call: "c",
					item: String(row),
					authorization: granted,
				}),
			);
			// Another child of the same phase whose end stays unknown.
			await root.journal.sendRemote(other!.id, { requestKey: "other", digest: "other", host: HOST });
			root.journal.abandonRemote(other!.id);
			granted.journalAttempt = attempt!.id;
			const stop = new AbortController();
			const running = child.run(stop.signal);
			await sent.promise;
			vi.useFakeTimers();
			try {
				stop.abort();
				vi.advanceTimersByTime(REMOTE_CANCEL_GRACE_MS);
			} finally {
				vi.useRealTimers();
			}
			const result = await running;
			expect(result).toMatchObject({ exitCode: 1, unconfirmed: true });
			const late = { patch: patchOf("one.txt") };
			const freed = async () => {
				for (let i = 0; i < 100 && root.journal.attempt(attempt!.id)?.state !== "abandoned"; i++)
					await Bun.sleep(5);
				return root.journal.attempt(attempt!.id)?.state;
			};
			if (order === "before") {
				end.resolve(late);
				await Bun.sleep(5);
			}
			const prepared = {
				root,
				authorization: granted,
				attempt,
				releaseRows: release,
			} as unknown as PreparedManagedSpawn;
			const block = await finishManagedSpawn(prepared, { spendPossible: true, result });
			expect(block?.state).toBe("unverified");
			if (order === "after") {
				expect(root.unclaimedRows(bound)).toEqual([]);
				end.resolve(late);
			}
			expect(await freed()).toBe("abandoned");
			expect(root.unclaimedRows(bound)).toEqual([1]);
			expect(root.journal.attempt(other!.id)?.state).toBe("unknown");
			expect(root.journal.coverage(bound).ok).toBe(false);
			// Its changes are neither applied nor kept, and nothing is charged or started again.
			expect([child.exists("one.txt"), child.exists(`.git/artifacts/${child.id}.patch`)]).toEqual([false, false]);
			expect(child.policy.ops().map(op => [op.hold, op.outcome])).toEqual([["h", "spent"]]);
			expect(child.grants).toHaveLength(1);
		});
	}

	it("ignores another child's frames and rejects a malformed end", async () => {
		const sent: RpcHostExecRequest[] = [];
		const bridge = new RpcHostExecBridge(frame => sent.push(frame));
		const reply = (frame: object) => bridge.handleReply({ type: "host_exec_reply", ...frame } as RpcHostExecReply);
		reply({ id: "b", state: "enabled", hostExec: 1, capToken: "c1" });
		expect(bridge.remote).toBeUndefined();
		reply({ id: "b", state: "enabled", hostExec: 1, remoteChild: 1, capToken: "c1" });
		const events: string[] = [];
		const child = () =>
			bridge.remote!.child({ requestKey: "k", grant: "{}", digest: "d1", payload: "", attachments: [] }, frame =>
				events.push(frame.state),
			);
		const first = child();
		const { id } = sent.at(-1)!;
		reply({ id, state: "child_started", digest: "other", sessionId: "s" });
		reply({ id, state: "child_started", digest: "d1", sessionId: "s" });
		expect(events).toEqual(["child_started"]);
		reply({
			id,
			state: "child_ended",
			digest: "d1",
			outcome: { status: "completed", spendPossible: true, extra: 1 },
		});
		await expect(first).rejects.toThrow("malformed");
		const second = child();
		reply({ id: "b", state: "enabled", hostExec: 1, remoteChild: 1, capToken: "c2" });
		await expect(second).rejects.toThrow("reconnected");
	});
});
