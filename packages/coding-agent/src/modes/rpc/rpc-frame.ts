import { escapeJsonLineBreakers, stringifyJsonLine } from "@oh-my-pi/pi-utils/json";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { RpcChunkFrame } from "./rpc-types";

/** Maximum UTF-8 size of one newline-delimited RPC frame, including the newline. */
export const MAX_RPC_FRAME_BYTES = 1024 * 1024;
/** Maximum UTF-8 size of one logical frame reassembled by protocol v2. */
export const MAX_RPC_REASSEMBLED_BYTES = 64 * 1024 * 1024;

const RPC_CHUNK_PAYLOAD_BYTES = 256 * 1024;

export type RpcProtocolVersion = 1 | 2;

/** Stands in for a `message_update`'s shared snapshot while its frame skeleton serializes. */
const SHARED_MESSAGE_PLACEHOLDER = `\u0000omp-rpc-shared-message-${crypto.randomUUID()}\u0000`;
const SHARED_MESSAGE_PLACEHOLDER_JSON = JSON.stringify(SHARED_MESSAGE_PLACEHOLDER);

/**
 * Serialize-once only beats a plain `JSON.stringify` when object structure, not
 * string bytes, dominates the snapshot: JSC copies plain strings nearly at memcpy
 * speed, so splicing a string-heavy or few-block snapshot twice costs more than
 * serializing it twice. Measured in Bun: 1–12 blocks or >512 string chars per block
 * ran 10–90% slower via the splice; ≥16 small blocks ran 10–45% faster.
 */
const SHARED_MESSAGE_MIN_BLOCKS = 16;
const SHARED_MESSAGE_MAX_STRING_CHARS_PER_BLOCK = 512;

/** Whether a snapshot's `content` is block-heavy and string-light enough to serialize once. */
function isStructureHeavy(content: unknown): boolean {
	if (!Array.isArray(content) || content.length < SHARED_MESSAGE_MIN_BLOCKS) return false;
	const budget = content.length * SHARED_MESSAGE_MAX_STRING_CHARS_PER_BLOCK;
	let chars = 0;
	for (const block of content) {
		if (!isRecord(block)) continue;
		for (const key in block) {
			const value = block[key];
			if (typeof value === "string") {
				chars += value.length;
			} else if (isRecord(value)) {
				for (const nestedKey in value) {
					const nested = value[nestedKey];
					if (typeof nested === "string") chars += nested.length;
				}
			}
		}
		if (chars >= budget) return false;
	}
	return true;
}

/**
 * `stringifyJsonLine(frame)`, byte for byte. A streaming `message_update` aliases
 * one cumulative snapshot as both `message` and `assistantMessageEvent.partial`;
 * when that snapshot is structure-heavy it is serialized once and spliced into
 * both positions instead of being re-serialized per position on every token.
 */
function serializeFrame(frame: object): string {
	if (isRecord(frame) && frame.type === "message_update" && isRecord(frame.message)) {
		const event = frame.assistantMessageEvent;
		if (isRecord(event) && event.partial === frame.message && isStructureHeavy(frame.message.content)) {
			const messageJson = JSON.stringify(frame.message);
			const skeleton = JSON.stringify({
				...frame,
				message: SHARED_MESSAGE_PLACEHOLDER,
				assistantMessageEvent: { ...event, partial: SHARED_MESSAGE_PLACEHOLDER },
			});
			return escapeJsonLineBreakers(skeleton.split(SHARED_MESSAGE_PLACEHOLDER_JSON).join(messageJson));
		}
	}
	return stringifyJsonLine(frame);
}

interface PendingRpcChunks {
	chunkId: string;
	count: number;
	byteLength: number;
	nextIndex: number;
	chunks: Buffer[];
	receivedBytes: number;
}

interface ShrinkPass {
	stringCap: number;
	arrayLimit: number;
	objectLimit: number;
}

const SHRINK_PASSES: readonly ShrinkPass[] = [
	{ stringCap: 256 * 1024, arrayLimit: 512, objectLimit: 512 },
	{ stringCap: 64 * 1024, arrayLimit: 256, objectLimit: 256 },
	{ stringCap: 16 * 1024, arrayLimit: 128, objectLimit: 128 },
	{ stringCap: 4 * 1024, arrayLimit: 64, objectLimit: 64 },
	{ stringCap: 1024, arrayLimit: 32, objectLimit: 32 },
	{ stringCap: 256, arrayLimit: 8, objectLimit: 16 },
	{ stringCap: 64, arrayLimit: 1, objectLimit: 8 },
];

const STRING_ELISION_RESERVE = 80;
const METADATA_STRING_CAP = 1024;

function serializedFrameBytes(json: string): number {
	return Buffer.byteLength(json, "utf8") + 1;
}

function shrinkString(value: string, cap: number): string {
	if (value.length <= cap) return value;
	const headLength = Math.max(0, cap - STRING_ELISION_RESERVE);
	return `${value.slice(0, headLength)}\n…[${value.length - headLength} chars elided for RPC frame]`;
}

function shrinkValue(value: unknown, pass: ShrinkPass): unknown {
	if (typeof value === "string") return shrinkString(value, pass.stringCap);
	if (Array.isArray(value)) {
		const keep = Math.min(value.length, pass.arrayLimit);
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		const output: unknown[] = new Array(keep + (keep < value.length ? 1 : 0));
		for (let index = 0; index < keep; index++) output[index] = shrinkValue(value[index], pass);
		if (keep < value.length) output[keep] = `…[${value.length - keep} items elided for RPC frame]`;
		return output;
	}
	if (isRecord(value)) {
		const entries = Object.entries(value);
		const keep = Math.min(entries.length, pass.objectLimit);
		const output: Record<string, unknown> = {};
		for (let index = 0; index < keep; index++) {
			const [key, item] = entries[index];
			output[key] = shrinkValue(item, pass);
		}
		if (keep < entries.length) output.rpcFrameElidedKeys = entries.length - keep;
		return output;
	}
	return value;
}

/**
 * What the encoder keeps of a message a client has received: the SHA-256 of its JSON text. The text itself is
 * megabytes for a computer-use turn (screenshots), and the encoder keeps one per streamed message until the run
 * ends. The terminal `agent_end` frame only needs to know which of its messages the client already holds.
 */
function messageDigest(messageJson: string): string {
	return new Bun.CryptoHasher("sha256").update(messageJson).digest("hex");
}

/** Digest of the JSON a client reads for `message`: `JSON.stringify` is the text the frame carries it as. */
function liveMessageDigest(message: unknown): string | undefined {
	const json = JSON.stringify(message);
	return json === undefined ? undefined : messageDigest(json);
}

/** Digest of the `message` of an encoded `message_end` line, as the client parsed it. */
function encodedMessageDigest(encoded: string): string | undefined {
	const frame = JSON.parse(encoded);
	return isRecord(frame) && frame.type === "message_end" && Object.hasOwn(frame, "message")
		? liveMessageDigest(frame.message)
		: undefined;
}

/**
 * Emit protocol v2 chunk frames for one pre-serialized logical frame, one physical
 * JSONL line at a time so callers can write with backpressure instead of holding the
 * whole ~4/3-sized base64 transport in memory. The reassembly ceiling is enforced on
 * `Buffer.byteLength` BEFORE any full-payload allocation.
 */
function* encodeChunkedRpcFrames(frame: object, json: string, chunkId: string): Generator<string> {
	const byteLength = Buffer.byteLength(json, "utf8");
	if (byteLength > MAX_RPC_REASSEMBLED_BYTES) {
		yield `${stringifyJsonLine(overflowFrame(frame))}\n`;
		return;
	}
	const bytes = Buffer.from(json, "utf8");
	const count = Math.ceil(byteLength / RPC_CHUNK_PAYLOAD_BYTES);
	for (let index = 0; index < count; index++) {
		const chunk: RpcChunkFrame = {
			type: "rpc_chunk",
			chunkId,
			index,
			count,
			byteLength,
			data: bytes
				.subarray(index * RPC_CHUNK_PAYLOAD_BYTES, (index + 1) * RPC_CHUNK_PAYLOAD_BYTES)
				.toString("base64"),
		};
		const line = `${JSON.stringify(chunk)}\n`;
		if (serializedFrameBytes(line.slice(0, -1)) > MAX_RPC_FRAME_BYTES)
			throw new Error("RPC chunk exceeded the transport limit");
		yield line;
	}
}

function isRpcChunkFrame(value: unknown): value is RpcChunkFrame {
	return isRecord(value) && value.type === "rpc_chunk";
}

function decodeBase64(data: unknown): Buffer {
	if (
		typeof data !== "string" ||
		data.length === 0 ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
	)
		throw new Error("invalid rpc chunk data");
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data) throw new Error("invalid rpc chunk data");
	return bytes;
}

/** Reassemble protocol v2 chunk frames after each JSONL line has been parsed. */
export class RpcFrameDecoder {
	#pending?: PendingRpcChunks;

	push(value: unknown): object | undefined {
		if (!isRpcChunkFrame(value)) {
			if (this.#pending) throw new Error("rpc chunk sequence interrupted");
			if (!isRecord(value)) throw new Error("rpc frame must be an object");
			return value;
		}
		const { chunkId, index, count, byteLength } = value;
		if (
			typeof chunkId !== "string" ||
			chunkId.length === 0 ||
			chunkId.length > 128 ||
			!Number.isSafeInteger(index) ||
			!Number.isSafeInteger(count) ||
			!Number.isSafeInteger(byteLength) ||
			index < 0 ||
			count < 2 ||
			count > Math.ceil(MAX_RPC_REASSEMBLED_BYTES / RPC_CHUNK_PAYLOAD_BYTES) ||
			index >= count ||
			byteLength < MAX_RPC_FRAME_BYTES ||
			byteLength > MAX_RPC_REASSEMBLED_BYTES
		)
			throw new Error("invalid rpc chunk metadata");
		const bytes = decodeBase64(value.data);
		if (bytes.byteLength > RPC_CHUNK_PAYLOAD_BYTES) throw new Error("rpc chunk payload exceeds the transport limit");

		if (!this.#pending) {
			if (index !== 0) throw new Error("rpc chunk sequence must start at index 0");
			this.#pending = { chunkId, count, byteLength, nextIndex: 0, chunks: [], receivedBytes: 0 };
		}
		const pending = this.#pending;
		if (
			pending.chunkId !== chunkId ||
			pending.count !== count ||
			pending.byteLength !== byteLength ||
			pending.nextIndex !== index
		)
			throw new Error("rpc chunk sequence mismatch");
		pending.chunks.push(bytes);
		pending.receivedBytes += bytes.byteLength;
		pending.nextIndex++;
		if (pending.receivedBytes > pending.byteLength) throw new Error("rpc chunk sequence exceeds declared length");
		if (pending.nextIndex < pending.count) return undefined;
		if (pending.receivedBytes !== pending.byteLength) throw new Error("rpc chunk sequence length mismatch");

		this.#pending = undefined;
		const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pending.chunks));
		const frame: unknown = JSON.parse(decoded);
		if (!isRecord(frame)) throw new Error("rpc frame must be an object");
		return frame;
	}
}

function compactTerminalFrame(
	frame: object,
	streamedMessageCount: number,
	streamedDigests?: readonly string[],
): object {
	if (!isRecord(frame) || frame.type !== "agent_end" || !Array.isArray(frame.messages)) return frame;
	let streamed = Number.isSafeInteger(streamedMessageCount)
		? Math.min(Math.max(0, streamedMessageCount), frame.messages.length)
		: 0;
	if (streamedDigests) {
		streamed = 0;
		const limit = Math.min(streamedDigests.length, frame.messages.length);
		while (streamed < limit && streamedDigests[streamed] === liveMessageDigest(frame.messages[streamed])) {
			streamed++;
		}
	}
	return {
		...frame,
		messages: frame.messages.slice(streamed),
		messageCount: frame.messages.length,
	};
}

function overflowFrame(frame: object): object {
	if (!isRecord(frame)) return { type: "rpc_frame_error", error: "RPC frame exceeded the transport limit" };
	if (frame.type === "response") {
		return {
			id: typeof frame.id === "string" ? shrinkString(frame.id, METADATA_STRING_CAP) : undefined,
			type: "response",
			command: typeof frame.command === "string" ? shrinkString(frame.command, METADATA_STRING_CAP) : "unknown",
			success: false,
			error: "RPC response exceeded the transport limit",
		};
	}
	if (frame.type === "agent_end") {
		return {
			type: "agent_end",
			messages: [],
			messageCount: typeof frame.messageCount === "number" ? frame.messageCount : 0,
		};
	}
	return {
		type: "rpc_frame_error",
		originalType: typeof frame.type === "string" ? shrinkString(frame.type, METADATA_STRING_CAP) : undefined,
		error: "RPC frame exceeded the transport limit",
	};
}

/** `json` plus trailing JSON whitespace so a chunked frame meets the decoder's {@link MAX_RPC_FRAME_BYTES} minimum. */
function padToChunkMinimum(json: string): string {
	const bytes = Buffer.byteLength(json, "utf8");
	return bytes >= MAX_RPC_FRAME_BYTES ? json : json + " ".repeat(MAX_RPC_FRAME_BYTES - bytes);
}

function encodeRpcFrameFromJson(
	frame: object,
	json: string,
	streamedMessageCount: number,
	streamedDigests?: readonly string[],
	limit = MAX_RPC_FRAME_BYTES,
): string {
	if (serializedFrameBytes(json) <= limit) return `${json}\n`;
	if (isRecord(frame) && frame.type === "response") {
		return `${stringifyJsonLine(overflowFrame(frame))}\n`;
	}

	const compacted = compactTerminalFrame(frame, streamedMessageCount, streamedDigests);
	json = stringifyJsonLine(compacted);
	if (serializedFrameBytes(json) <= limit) return `${json}\n`;

	for (const pass of SHRINK_PASSES) {
		json = stringifyJsonLine(shrinkValue(compacted, pass));
		if (serializedFrameBytes(json) <= limit) return `${json}\n`;
	}

	return `${stringifyJsonLine(overflowFrame(compacted))}\n`;
}

/** Serialize a complete JSONL frame while enforcing the transport byte ceiling. */
export function encodeRpcFrame(frame: object, streamedMessageCount = 0): string {
	return encodeRpcFrameFromJson(frame, serializeFrame(frame), streamedMessageCount);
}

/** Stateful encoder that tracks which messages a client has already received. */
export class RpcFrameEncoder {
	/** Digests of the messages streamed since the run started, in order (see {@link messageDigest}). */
	#streamedMessages: string[] = [];
	#protocolVersion: RpcProtocolVersion = 1;
	#chunkCounter = 0;
	/** Largest physical line (UTF-8 bytes including the newline) this encoder emits. */
	readonly #limit: number;

	/**
	 * @param reserveBytes bytes a host adds to every physical line after encoding (the shard's `session`
	 * envelope). Lines stay within {@link MAX_RPC_FRAME_BYTES} once the host has added them.
	 */
	constructor(reserveBytes = 0) {
		this.#limit = MAX_RPC_FRAME_BYTES - reserveBytes;
	}

	setProtocolVersion(version: number): void {
		if (version !== 1 && version !== 2) throw new Error(`Unsupported RPC protocol version: ${version}`);
		this.#protocolVersion = version;
	}

	/**
	 * Largest UTF-8 JSON size (excluding the newline) of a frame delivered intact under the negotiated
	 * protocol. A larger response is replaced by a transport-limit error; other frames are shrunk.
	 */
	get maxIntactFrameBytes(): number {
		return this.#protocolVersion === 2 ? MAX_RPC_REASSEMBLED_BYTES : this.#limit - 1;
	}

	/**
	 * Encode one logical frame into physical JSONL lines. Encoder bookkeeping runs
	 * eagerly; only chunk emission is lazy, so a chunked result can be streamed to
	 * stdout with backpressure without holding the whole transport in memory. The
	 * returned iterable MUST be fully consumed exactly once.
	 */
	encodeFrames(source: object): Iterable<string> {
		// A message_end's `message` is read once, by copying the frame, so its digest comes from the live message
		// instead of a parse of the encoded line.
		const frame = isRecord(source) && source.type === "message_end" ? { ...source } : source;
		if (isRecord(frame) && frame.type === "agent_start") this.#streamedMessages = [];
		const json = serializeFrame(frame);
		let frames: Iterable<string>;
		let singleFrame: string | undefined;
		if (this.#protocolVersion === 2 && serializedFrameBytes(json) > this.#limit) {
			const compacted = compactTerminalFrame(frame, this.#streamedMessages.length, this.#streamedMessages);
			// Reuse the original serialization when compaction was a no-op.
			const compactedJson = compacted === frame ? json : stringifyJsonLine(compacted);
			if (serializedFrameBytes(compactedJson) > this.#limit) {
				// A chunked frame is at least MAX_RPC_FRAME_BYTES long (decoders reject less): pad the
				// few bytes between a reserved limit and it with JSON whitespace.
				const padded = padToChunkMinimum(compactedJson);
				frames = encodeChunkedRpcFrames(compacted, padded, `rpc-${++this.#chunkCounter}`);
			} else {
				singleFrame = `${compactedJson}\n`;
				frames = [singleFrame];
			}
		} else {
			singleFrame = encodeRpcFrameFromJson(
				frame,
				json,
				this.#streamedMessages.length,
				this.#streamedMessages,
				this.#limit,
			);
			frames = [singleFrame];
		}
		if (!isRecord(frame)) return frames;
		if (frame.type === "message_end") {
			// What the client received is the frame's own message, unless the frame was shrunk to fit: then it is the
			// shrunk copy, which only the line holds.
			const delivered =
				this.#protocolVersion === 2 || singleFrame === `${json}\n`
					? liveMessageDigest(frame.message)
					: singleFrame !== undefined
						? encodedMessageDigest(singleFrame)
						: undefined;
			if (delivered !== undefined) this.#streamedMessages.push(delivered);
		} else if (frame.type === "agent_end" && frame.willContinue !== true) this.#streamedMessages = [];
		return frames;
	}

	encode(frame: object): string {
		let encoded = "";
		for (const line of this.encodeFrames(frame)) encoded += line;
		return encoded;
	}
}
