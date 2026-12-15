import { connect, type NetConnectOpts } from "node:net";
import type { Tool, ToolCall } from "@oh-my-pi/pi-ai";
import { dlopen, FFIType, ptr } from "bun:ffi";
import type { RpcHostToolCallRequest, RpcHostToolCancelRequest } from "../../modes/rpc/rpc-types";
import date from "./prompts/current-date.md" with { type: "text" };
import git from "./prompts/library-git.md" with { type: "text" };
import rg from "./prompts/library-rg.md" with { type: "text" };
import readFile from "./prompts/read.md" with { type: "text" };
import roster from "./prompts/roster-lookup.md" with { type: "text" };
import search from "./prompts/search-all.md" with { type: "text" };
import rooms from "./prompts/search-rooms.md" with { type: "text" };

const FD = 3;
const MAX_CALL_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 512 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const string = Object.freeze({ type: "string" as const });
const strings = Object.freeze({ type: "array" as const, items: string });
type Field = typeof strings | (typeof string & { enum?: readonly string[] });

function tool(name: string, description: string, properties: Record<string, Field>, optional?: string) {
	return Object.freeze({
		name,
		description,
		parameters: Object.freeze({
			type: "object" as const,
			properties: Object.freeze(properties),
			required: Object.freeze(Object.keys(properties).filter(key => key !== optional)),
			additionalProperties: false,
		}),
	});
}

const definitions = [
	tool("library_rg", rg, { args: strings }),
	tool("search_all", search, { query: string }),
	tool("search_rooms", rooms, { term: string }),
	tool(
		"library_git",
		git,
		{
			repo: string,
			subcommand: Object.freeze({ ...string, enum: Object.freeze(["log", "show", "rev-parse"]) }),
			args: strings,
		},
		"args",
	),
	tool("current_date", date, {}),
	tool("roster_lookup", roster, { handles: strings }),
	tool("read", readFile, {
		path: string,
	}),
];
const schemas = new Map(definitions.map(definition => [definition.name, definition.parameters]));
export const librarianTools: Tool[] = definitions;
Object.freeze(librarianTools);

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function encodeCall(call: ToolCall, id: string): string {
	const schema = schemas.get(call.name);
	if (call.type !== "toolCall" || typeof call.id !== "string" || !call.id || !schema || !isObject(call.arguments)) {
		throw new Error("Invalid librarian tool call");
	}
	const args = call.arguments;
	const prototype = Object.getPrototypeOf(args);
	if (prototype !== Object.prototype && prototype !== null) throw new Error("Invalid librarian tool arguments");
	if (schema.required.some(key => !Object.hasOwn(args, key))) throw new Error("Invalid librarian tool arguments");
	// Bound allocations before serialization; the encoded-frame check below also counts escaping and UTF-8.
	let remaining = MAX_CALL_BYTES - call.id.length;
	for (const key in args) {
		if (!Object.hasOwn(args, key)) continue;
		const field = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
		const value = args[key];
		if (field?.type === "string" && typeof value === "string" && (!field.enum || field.enum.includes(value))) {
			remaining -= value.length;
		} else if (field?.type === "array" && Array.isArray(value)) {
			remaining -= value.length;
			if (remaining < 0) throw new Error("Librarian tool call exceeds the frame limit");
			for (const item of value) {
				if (typeof item !== "string") throw new Error("Invalid librarian tool arguments");
				remaining -= item.length;
				if (remaining < 0) throw new Error("Librarian tool call exceeds the frame limit");
			}
		} else {
			throw new Error("Invalid librarian tool arguments");
		}
	}
	if (remaining < 0) throw new Error("Librarian tool call exceeds the frame limit");
	const frame: RpcHostToolCallRequest = {
		type: "host_tool_call",
		id,
		toolCallId: call.id,
		toolName: call.name,
		arguments: args,
	};
	const line = `${JSON.stringify(frame)}\n`;
	if (Buffer.byteLength(line) > MAX_CALL_BYTES) throw new Error("Librarian tool call exceeds the frame limit");
	return line;
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
	return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

type Result = { text: string; isError: boolean };

function decodeResult(line: Buffer, id: string): Result {
	const json = utf8.decode(line);
	const frame: unknown = JSON.parse(json);
	if (
		!exact(frame, "type", "id", "isError", "result") ||
		frame.type !== "host_tool_result" ||
		frame.id !== id ||
		typeof frame.isError !== "boolean" ||
		!exact(frame.result, "content") ||
		!Array.isArray(frame.result.content) ||
		frame.result.content.length !== 1
	) {
		throw new Error("Invalid host tool result");
	}
	const part: unknown = frame.result.content[0];
	if (!exact(part, "type", "text") || part.type !== "text" || typeof part.text !== "string") {
		throw new Error("Invalid host tool result");
	}
	// JSON.parse hides duplicate keys. This closed shape has exactly seven member separators,
	// so any additional colon outside a string was a member overwritten during parsing.
	let members = 0;
	let quoted = false;
	for (let i = 0; i < json.length; i++) {
		const code = json.charCodeAt(i);
		if (code === 34) quoted = !quoted;
		else if (quoted && code === 92) i++;
		else if (!quoted && code === 58) members++;
	}
	if (members !== 7) throw new Error("Duplicate host tool result keys");
	return { text: part.text, isError: frame.isError };
}

function checkInheritedPeer(): void {
	const mac = process.platform === "darwin";
	if (!mac && process.platform !== "linux") throw new Error("The inherited host tool socket is unsupported");
	const libc = dlopen(mac ? "libSystem.B.dylib" : "libc.so.6", {
		getpeername: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		poll: { args: [FFIType.ptr, mac ? FFIType.u32 : FFIType.u64, FFIType.i32], returns: FFIType.i32 },
	});
	try {
		const address = new Uint8Array(128);
		const size = new Uint32Array([address.length]);
		const type = new Int32Array(1);
		// An inherited connected Unix stream is the authority here; there is no named endpoint or handshake.
		if (
			libc.symbols.getpeername(FD, ptr(address), ptr(size)) !== 0 ||
			size[0]! < 2 ||
			(mac ? address[1] : new Uint16Array(address.buffer, 0, 1)[0]) !== 1 // AF_UNIX
		) {
			throw new Error("fd3 must be a connected Unix host tool socket");
		}
		size[0] = type.byteLength;
		const SOL_SOCKET = mac ? 0xffff : 1;
		const SO_TYPE = mac ? 0x1008 : 3;
		if (libc.symbols.getsockopt(FD, SOL_SOCKET, SO_TYPE, ptr(type), ptr(size)) !== 0 || type[0] !== 1) {
			throw new Error("fd3 must be a stream host tool socket");
		}
		// Before any call the peer must be quiet. Readable, hangup and error all invalidate the socket.
		const pollfd = new Int32Array([FD, 0]);
		new Int16Array(pollfd.buffer)[2] = 1; // POLLIN
		if (libc.symbols.poll(ptr(pollfd), mac ? 1 : 1n, 0) !== 0) {
			throw new Error("fd3 host tool socket is closed or has unexpected input");
		}
	} finally {
		libc.close();
	}
}

export function openToolPipe(
	signal: AbortSignal,
	countBytes?: (bytes: number) => void,
	onFailure?: () => void,
): { execute(call: ToolCall): Promise<Result>; close(): void } {
	signal.throwIfAborted();
	checkInheritedPeer();
	// Bun adopts a connected fd through net.connect, not the Node Socket constructor.
	const socket = connect({ fd: FD } as NetConnectOpts);
	let closed: Error | undefined;
	let pending: { id: string; resolve(result: Result): void; reject(error: Error): void } | undefined;
	let sequence = 0;
	let buffer: Buffer | undefined;
	let buffered = 0;

	function stop(error: Error, cancel = false): void {
		if (closed) return;
		closed = error;
		signal.removeEventListener("abort", abort);
		const request = pending;
		pending = undefined;
		buffer = undefined;
		request?.reject(error);
		if (!cancel) onFailure?.();
		if (cancel && request && !socket.destroyed && socket.writable) {
			const frame: RpcHostToolCancelRequest = {
				type: "host_tool_cancel",
				id: String(++sequence),
				targetId: request.id,
			};
			try {
				const line = `${JSON.stringify(frame)}\n`;
				countBytes?.(Buffer.byteLength(line));
				// Let a ready peer receive cancellation without keeping the descriptor open on a stalled peer.
				const timer = setTimeout(() => socket.destroy(), 100);
				timer.unref();
				socket.once("close", () => clearTimeout(timer));
				socket.end(line, () => socket.destroy());
				return;
			} catch {
				// A refused byte charge or broken write cannot delay closing.
			}
		}
		socket.destroy();
	}

	function abort(): void {
		stop(new Error("Host tool pipe aborted"), true);
	}

	socket.on("error", () => stop(new Error("Host tool pipe I/O failed")));
	socket.on("end", () => stop(new Error("Host tool pipe reached EOF")));
	socket.on("close", () => stop(new Error("Host tool pipe disconnected")));
	socket.on("data", (data: Buffer) => {
		if (closed) return;
		try {
			countBytes?.(data.length);
			if (!pending) throw new Error("Unexpected host tool result");
			const newline = data.indexOf(10);
			const size = newline < 0 ? data.length : newline;
			if (buffered + size >= MAX_RESULT_BYTES) throw new Error("Host tool result exceeds the frame limit");
			if (newline < 0) {
				buffer ??= Buffer.allocUnsafe(MAX_RESULT_BYTES - 1);
				buffer.set(data, buffered);
				buffered += size;
				return;
			}
			if (newline !== data.length - 1) throw new Error("Unexpected bytes after host tool result");
			let line = data.subarray(0, size);
			if (buffer) {
				buffer.set(line, buffered);
				line = buffer.subarray(0, buffered + size);
			}
			const result = decodeResult(line, pending.id);
			const request = pending;
			pending = undefined;
			buffer = undefined;
			buffered = 0;
			request.resolve(result);
		} catch {
			stop(new Error("Host tool pipe rejected the result"));
		}
	});
	signal.addEventListener("abort", abort, { once: true });

	return {
		async execute(call) {
			if (closed) throw closed;
			if (pending) throw new Error("A host tool call is already pending");
			const id = String(sequence + 1);
			const line = encodeCall(call, id);
			sequence++;
			const bytes = Buffer.byteLength(line);
			const { promise, resolve, reject } = Promise.withResolvers<Result>();
			pending = { id, resolve, reject };
			try {
				countBytes?.(bytes);
				socket.write(line);
			} catch {
				stop(new Error("Host tool pipe could not send the call"));
			}
			return promise;
		},
		close() {
			stop(new Error("Host tool pipe closed"));
		},
	};
}
