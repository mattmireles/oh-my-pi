import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { connect, type NetConnectOpts, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { librarianTools, openToolPipe } from "../src/cli/isolated/tools";
import type { RpcHostToolCallRequest, RpcHostToolCancelRequest } from "../src/modes/rpc/rpc-types";

const CHILD_MODE = "OMP_TEST_ISOLATED_FD3_CHILD";
const childMode = Bun.env[CHILD_MODE];
const supported = process.platform === "darwin" || process.platform === "linux";
const limit = 512 * 1024;

function call(name = "current_date", args: ToolCall["arguments"] = {}): ToolCall {
	return { type: "toolCall", id: `model-${name}`, name, arguments: args };
}

function reply(id: string, text = "synthetic", isError = false): string {
	return `${JSON.stringify({ type: "host_tool_result", id, isError, result: { content: [{ type: "text", text }] } })}\n`;
}

function spawnFixture(mode: string, fd?: number) {
	return Bun.spawn({
		cmd: [process.execPath, "--no-env-file", "test", import.meta.path],
		env: { HOME: Bun.env.HOME, TMPDIR: Bun.env.TMPDIR, OMP_NO_AMBIENT_KEYS: "1", [CHILD_MODE]: mode },
		stdio: fd === undefined ? ["ignore", "ignore", "pipe"] : ["ignore", "ignore", "pipe", fd],
		timeout: 4_000,
	});
}

function socketPair(kind = 1): [number, number] {
	const mac = process.platform === "darwin";
	const libc = dlopen(mac ? "libSystem.B.dylib" : "libc.so.6", {
		socketpair: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
		ioctl: { args: [FFIType.i32, FFIType.u64], returns: FFIType.i32 },
	});
	try {
		const sockets = new Int32Array(2);
		if (libc.symbols.socketpair(1, kind, 0, ptr(sockets)) !== 0) throw new Error("Cannot create test socket pair");
		const pair: [number, number] = [sockets[0]!, sockets[1]!];
		const FIOCLEX = mac ? 0x20006601n : 0x5451n;
		if (pair.some(fd => libc.symbols.ioctl(fd, FIOCLEX) !== 0)) {
			for (const fd of pair) fs.closeSync(fd);
			throw new Error("Cannot mark test socket pair close-on-exec");
		}
		return pair;
	} finally {
		libc.close();
	}
}

async function runHost(
	mode: string,
	run: (host: {
		socket: Socket;
		next(): Promise<RpcHostToolCallRequest | RpcHostToolCancelRequest>;
		abort(): void;
	}) => Promise<void>,
) {
	const [host, child] = socketPair();
	const proc = spawnFixture(mode, child);
	fs.closeSync(child);
	const socket = connect({ fd: host } as NetConnectOpts);
	const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
	const stderr = new Response(proc.stderr).text();
	try {
		await run({
			socket,
			async next() {
				const line = await Promise.race([
					lines.next(),
					proc.exited.then(async () => {
						throw new Error(await stderr);
					}),
				]);
				if (line.done) throw new Error(`Unexpected child EOF: ${await stderr}`);
				return JSON.parse(line.value);
			},
			abort: () => proc.kill("SIGTERM"),
		});
		expect(await proc.exited, await stderr).toBe(0);
	} finally {
		socket.destroy();
		if (proc.exitCode === null) proc.kill("SIGKILL");
		await proc.exited;
	}
}

if (childMode !== undefined) {
	test("fd3 child fixture", async () => {
		const controller = new AbortController();
		if (childMode === "invalid-startup") {
			expect(() => openToolPipe(controller.signal)).toThrow(/fd3/);
			return;
		}
		if (childMode === "abort") process.once("SIGTERM", () => controller.abort());
		if (childMode === "idle-eof") {
			const failed = Promise.withResolvers<void>();
			const pipe = openToolPipe(controller.signal, undefined, failed.resolve);
			await pipe.execute(call());
			await failed.promise;
			await expect(pipe.execute(call())).rejects.toThrow(/pipe/);
			return;
		}
		let bytes = 0;
		const pipe = openToolPipe(controller.signal, count => {
			bytes += count;
			if (childMode === "budget" && bytes > 200) throw new Error("Synthetic output budget exhausted");
		});
		try {
			if (childMode === "success") {
				for (const bad of [
					call("arbitrary_tool"),
					call("read"),
					call("current_date", { unexpected: true }),
					call("library_rg", { args: ["valid", 1] }),
					call("roster_lookup", { handles: "not-an-array" }),
					call("library_git", { repo: "example", subcommand: "status" }),
					call("library_git", { repo: "example", subcommand: "log", args: null }),
					call("search_all", { query: "😀".repeat(20_000) }),
				]) {
					await expect(pipe.execute(bad)).rejects.toThrow();
				}
				const first = pipe.execute(call("library_git", { repo: "example", subcommand: "rev-parse" }));
				await expect(pipe.execute(call())).rejects.toThrow(/pending/);
				expect(await first).toEqual({ text: "  denied: 𝕏\n", isError: true });
				const second = pipe.execute(call());
				const beforeResult = bytes;
				const next = await second;
				expect(bytes - beforeResult).toBe(limit);
				expect(next.isError).toBe(false);
				expect(next.text).toMatch(/^z+$/);
			} else if (childMode === "replay") {
				expect(await pipe.execute(call())).toEqual({ text: "synthetic", isError: false });
				await expect(pipe.execute(call())).rejects.toThrow(/pipe/);
				await expect(pipe.execute(call())).rejects.toThrow(/pipe/);
			} else {
				await expect(pipe.execute(call())).rejects.toThrow(/pipe/);
				await expect(pipe.execute(call())).rejects.toThrow(/pipe/);
			}
		} finally {
			pipe.close();
		}
	});
} else {
	test("the seven tool schemas are closed and the Git arguments are optional", () => {
		expect(librarianTools.map(tool => tool.name)).toEqual([
			"library_rg",
			"search_all",
			"search_rooms",
			"library_git",
			"current_date",
			"roster_lookup",
			"read",
		]);
		for (const tool of librarianTools) expect(tool.parameters).toMatchObject({ additionalProperties: false });
		expect(librarianTools[3]?.parameters).toMatchObject({
			required: ["repo", "subcommand"],
			properties: { subcommand: { enum: ["log", "show", "rev-parse"] }, args: { items: { type: "string" } } },
		});
	});

	test.skipIf(!supported)(
		"exchanges exact calls and accepts split UTF-8 and the inclusive result byte limit",
		async () => {
			await runHost("success", async ({ socket, next }) => {
				const request = await next();
				expect(request).toEqual({
					type: "host_tool_call",
					id: expect.any(String),
					toolCallId: "model-library_git",
					toolName: "library_git",
					arguments: { repo: "example", subcommand: "rev-parse" },
				});
				const denied = Buffer.from(reply(request.id, "  denied: 𝕏\n", true));
				const split = denied.indexOf(Buffer.from("𝕏")) + 1;
				socket.write(denied.subarray(0, split));
				socket.write(denied.subarray(split));
				const other = await next();
				expect(other.id).not.toBe(request.id);
				const text = "z".repeat(limit - Buffer.byteLength(reply(other.id, "")));
				socket.write(reply(other.id, text));
			});
		},
	);

	test.skipIf(!supported)("refuses wrong descriptors, preexisting data and a dead peer at startup", async () => {
		const invalid = async (fd?: number) => {
			const child = spawnFixture("invalid-startup", fd);
			const stderr = await new Response(child.stderr).text();
			expect(await child.exited, stderr).toBe(0);
		};
		await invalid();
		const file = fs.openSync(import.meta.path, "r");
		try {
			await invalid(file);
		} finally {
			fs.closeSync(file);
		}
		for (const scenario of ["closed", "data", "datagram"] as const) {
			const [host, child] = socketPair(scenario === "datagram" ? 2 : 1);
			try {
				if (scenario === "closed") fs.closeSync(host);
				if (scenario === "data") fs.writeSync(host, "{}\n");
				await invalid(child);
			} finally {
				fs.closeSync(child);
				if (scenario !== "closed") fs.closeSync(host);
			}
		}
	});

	test.skipIf(!supported).each([
		["invalid JSON", () => "{\n"],
		["wrong ID", () => reply("wrong-id")],
		["embedded duplicate key", (id: string) => reply(id).replace('"id":', '"id":"old","i\\u0064":')],
		["missing isError", (id: string) => reply(id).replace('"isError":false,', "")],
		["extra details", (id: string) => reply(id).replace('"content":', '"details":{},"content":')],
		["multiple frames", (id: string) => reply(id) + reply(id)],
		[
			"invalid UTF-8",
			(id: string) => {
				const bytes = Buffer.from(reply(id));
				bytes[bytes.indexOf("synthetic")] = 0xff;
				return bytes;
			},
		],
		["oversize with LF", (id: string) => reply(id, "z".repeat(limit - Buffer.byteLength(reply(id, "")) + 1))],
		["oversize without LF", () => Buffer.alloc(limit, 0x20)],
	] as const)("poisons the pipe on %s", async (_label, response) => {
		await runHost("reject", async ({ socket, next }) => {
			const { id } = await next();
			socket.write(response(id));
		});
	});

	test.skipIf(!supported)("notifies the active provider of EOF between tool calls", async () => {
		await runHost("idle-eof", async ({ socket, next }) => {
			const { id } = await next();
			socket.end(reply(id));
		});
	});

	test.skipIf(!supported)("rejects a replay while another call is pending", async () => {
		await runHost("replay", async ({ socket, next }) => {
			const first = await next();
			socket.write(reply(first.id));
			await next();
			socket.write(reply(first.id));
		});
	});

	test.skipIf(!supported)("rejects truncated EOF and exhausts the caller's byte budget", async () => {
		await runHost("reject", async ({ socket, next }) => {
			const { id } = await next();
			socket.end(reply(id).slice(0, -1));
		});
		await runHost("budget", async ({ socket, next }) => {
			const { id } = await next();
			socket.write(reply(id, "synthetic".repeat(32)));
		});
	});

	test.skipIf(!supported)("cancels the pending request on abort, then closes", async () => {
		await runHost("abort", async ({ next, abort }) => {
			const request = await next();
			abort();
			const cancellation = await next();
			expect(cancellation).toEqual({
				type: "host_tool_cancel",
				id: expect.any(String),
				targetId: request.id,
			});
			expect(cancellation.id).not.toBe(request.id);
		});
	});
}
