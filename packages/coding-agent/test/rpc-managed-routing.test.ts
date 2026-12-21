/**
 * Plan 079 wire contract over a real RPC server: a managed engine advertises `managedRouting: 1` in its
 * `ready` frame and `get_state`; a stock one is unchanged, and `get_subscription_usage` returns pools only
 * when asked (`includePools`), so stock answers stay byte-identical.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";

async function rpcExchange(
	mode: "managed" | "stock" | "paired" | "blocked",
	requests: object[],
): Promise<Record<string, unknown>[]> {
	using dir = TempDir.createSync("omp-rpc-managed-");
	const env = {
		HOME: dir.path(),
		PATH: Bun.env.PATH ?? "/usr/bin:/bin",
		OMP_NO_AMBIENT_KEYS: "1",
		PI_CODING_AGENT_DIR: dir.path(),
		PI_NO_TITLE: "1",
	};
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "fixtures", "managed-rpc-agent.ts"), dir.path(), mode],
		{
			cwd: dir.path(),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env,
		},
	);
	const frames: Record<string, unknown>[] = [];
	try {
		const lines = readJsonl(child.stdout as ReadableStream<Uint8Array>);
		for await (const line of lines) {
			const frame = line as Record<string, unknown>;
			if (frame.type === "ready") {
				frames.push(frame);
				for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
				child.stdin.flush();
				continue;
			}
			if (frame.type !== "response") continue;
			frames.push(frame);
			if (frames.length === requests.length + 1) break;
		}
	} finally {
		child.kill();
		await child.exited;
	}
	return frames;
}

const REQUESTS = [
	{ id: "state", type: "get_state" },
	{ id: "usage", type: "get_subscription_usage" },
	{ id: "pools", type: "get_subscription_usage", includePools: true },
	{ id: "host", type: "start_managed_task", toolCallId: "call_a", handle: "0".repeat(64), params: {} },
	{ id: "cancel", type: "cancel_managed_task", toolCallId: "call_a", handle: "0".repeat(64) },
];

function byId(frames: Record<string, unknown>[], id: string): Record<string, unknown> {
	return frames.find(frame => frame.id === id)?.data as Record<string, unknown>;
}

function expectChatOnly(ready: Record<string, unknown>, responses: Record<string, unknown>[]) {
	expect(Object.hasOwn(ready, "managedTasks")).toBe(false);
	expect(Object.hasOwn(byId(responses, "state"), "managedTasks")).toBe(false);
	for (const id of ["host", "cancel"]) {
		expect(responses.find(frame => frame.id === id)).toMatchObject({
			success: false,
			error: expect.stringContaining("Unknown command:"),
		});
	}
}

it("a managed engine advertises the routing capability; pools are opt-in", async () => {
	const [ready, ...responses] = await rpcExchange("managed", REQUESTS);
	expectChatOnly(ready!, responses);
	expect(ready).toMatchObject({ type: "ready", managedRouting: 1 });
	expect(byId(responses, "state")).toMatchObject({ managedRouting: 1 });
	expect(byId(responses, "usage")).toEqual({ providers: [] });
	expect(byId(responses, "pools")).toMatchObject({ providers: [], pools: [], sampledAt: expect.any(Number) });
}, 30_000);

for (const mode of ["paired", "blocked"] as const) {
	it(`advertises protocol 2 on a ${mode} launch`, async () => {
		const [ready, ...responses] = await rpcExchange(mode, REQUESTS);
		expectChatOnly(ready!, responses);
		expect(ready).toMatchObject({ type: "ready", managedRouting: 2 });
		expect(byId(responses, "state")).toMatchObject({ managedRouting: 2 });
	}, 30_000);
}

it("a stock engine's ready frame, state and usage answer carry nothing new", async () => {
	const [ready, ...responses] = await rpcExchange("stock", REQUESTS);
	expectChatOnly(ready!, responses);
	expect(Object.hasOwn(ready!, "managedRouting")).toBe(false);
	expect(Object.hasOwn(byId(responses, "state"), "managedRouting")).toBe(false);
	expect(byId(responses, "usage")).toEqual({ providers: [] });
}, 30_000);

