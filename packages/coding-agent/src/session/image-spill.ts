/**
 * Heap release for the image bytes a finished tool call leaves in its result `details`.
 *
 * An MCP tool that returns a screenshot keeps the raw response in `details` (`rawContent[].data`, for `bash`-dispatched
 * tool commands under `details.toolCommands[].inner`). Persistence writes that string inline into the session JSONL, so the
 * live entry holds a second, never-read copy of every screenshot for as long as the session lives: ~0.35 MB per
 * computer-use turn, 118 MB of a 135 MB transcript. The model sees only `content`; the bytes matter again only when the
 * entry is serialized (RPC pages, export, a transcript rewrite).
 *
 * `ImageSpillStore` moves such a string out of the JS heap into an anonymous (already unlinked) temp file this process owns,
 * and leaves a getter on the payload object in its place. Every reader still sees the same string: `JSON.stringify`,
 * spread, `structuredClone` and plain reads all call the getter, which reads the bytes back and checks them against the
 * digest taken when they were spilled. Nothing about the persisted JSONL, the pages, the exports or the model context
 * changes; the getter is the only difference.
 *
 * Why a private spill file and not a handle into the session JSONL: the JSONL is not a stable address. Any full rewrite
 * (a rename of the title slot, a `/move` header edit, a branch, a recovery after a write conflict, an indexed or SQL
 * backend that has no file at all) moves every byte after the first edit, and another process may append to or replace
 * the file. The spill file is written once, by this process, and is never moved, truncated or shared, so a handle into it
 * cannot dangle; it has no path to clean up and the OS reclaims it when the process exits or when the store is collected.
 *
 * Shell traces ride the same file. A finished `bash` call keeps its replay history and compiled units in `details.trace`
 * (`history`, `units`): parsed objects take about 2.3 times the JSON they came from, and nothing reads them again except a
 * serializer (RPC page, journal write, export) or a terminal card rendering one result. `spillShellTrace` writes each of
 * those two arrays as JSON text and leaves a getter that parses it back, so every serializer emits the same bytes. The
 * result is a fresh parse per read (never cached, so a reader that mutates what it got changes only its copy).
 * `PI_TRACE_SPILL=0` keeps traces in memory; `PI_IMAGE_SPILL=0` turns the whole spill file off.
 *
 * Failure policy: a spill that cannot be written (disk full, no temp dir) leaves the payload untouched, so the bytes stay
 * in memory (logged once; `strict` stores, used by the tests, throw instead). A read that cannot be satisfied or does not
 * match its digest throws `ImageSpillError`: there is no other copy to substitute, and a transcript missing data must
 * never be written, so the surrounding persist or page fails loudly instead of emitting wrong bytes.
 */
import { closeSync, constants, fstatSync, openSync, readSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { escapeJsonLineBreakers, logger, stringifyJsonLine } from "@oh-my-pi/pi-utils";

/** Smallest string worth a file round trip: below this the heap cost is noise and a read costs more than it saves. */
export const IMAGE_SPILL_MIN_CHARS = 64 * 1024;

/** Deepest `details` nesting searched for image payloads (tool commands nest `details.toolCommands[].inner.rawContent[]`). */
const MAX_SEARCH_DEPTH = 16;

/** How long the host must have been idle before deferred trace spills run, and how long one slice may take. */
const DEFER_QUIET_MS = 200;
const DEFER_SLICE_MS = 3;

let lastActivityAt = 0;
/** Start times of the commands in flight. */
const commandsInFlight = new Set<{ startedAt: number }>();
/** How long one command in flight holds the drain back; a long `bash` or a compaction must not starve every session's spill. */
const BUSY_HOLD_MS = 1500;

/**
 * Run one host command (an RPC command) as activity: deferred trace spills do not run while a command that started
 * less than {@link BUSY_HOLD_MS} ago is in flight, and wait {@link DEFER_QUIET_MS} after the last start or end of
 * one, so a client that opens a session and then reads every page meets plain objects and only afterwards sees them
 * dropped, while a command that runs for minutes cannot hold the drain back for longer than the cap.
 */
export async function withSpillActivity<T>(command: () => Promise<T>): Promise<T> {
	const running = { startedAt: performance.now() };
	commandsInFlight.add(running);
	lastActivityAt = running.startedAt;
	try {
		return await command();
	} finally {
		commandsInFlight.delete(running);
		lastActivityAt = performance.now();
	}
}

/** How long the host has been quiet for the drain, or 0 while a recent command is in flight. */
function quietForMs(now: number): number {
	for (const running of commandsInFlight) if (now - running.startedAt < BUSY_HOLD_MS) return 0;
	return now - lastActivityAt;
}

interface DeferredTrace {
	trace: unknown;
	isInert: (value: unknown) => boolean;
}

/** Smallest trace field (JSON chars) worth a file round trip. */
export const TRACE_SPILL_MIN_CHARS = 1024;

/** The `details.trace` fields a spill moves: the two arrays that hold every parsed record of a run. */
const TRACE_SPILL_FIELDS = ["history", "units"] as const;

export class ImageSpillError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ImageSpillError";
	}
}

interface SpillRef {
	readonly offset: number;
	readonly length: number;
	readonly digest: bigint | number;
}

/** What a spilled payload object records: enough for walkers to treat it as an opaque string of known length. */
interface SpilledPayload {
	readonly store: ImageSpillStore;
	readonly length: number;
}

const spilledPayloads = new WeakMap<object, SpilledPayload>();

/**
 * Fields of an object whose JSON text lives in a spill file, with the UTF-8 length that text has on a JSON-lines wire
 * (line breakers escaped, as {@link stringifyJsonLine} writes them), for walkers that must not read them.
 */
const spilledJsonFields = new WeakMap<object, Map<string, number>>();

/**
 * `Buffer.byteLength(stringifyJsonLine(value), "utf8")` without reading a spilled shell trace back: for a message whose
 * `details.trace` has fields in the spill file, it measures a copy with each of those fields as `null` and adds the
 * length of the text the field stands for, known from the spill. Equal to the length a real serialization has, so page
 * boundaries do not move. The trace object itself carries nothing extra (a walker such as the collab shrink pass sees
 * it as the plain object it is).
 */
export function jsonByteLength(value: unknown): number {
	const details = typeof value === "object" && value !== null ? (value as { details?: unknown }).details : undefined;
	const trace = typeof details === "object" && details !== null ? (details as { trace?: unknown }).trace : undefined;
	const fields = typeof trace === "object" && trace !== null ? spilledJsonFields.get(trace) : undefined;
	if (!fields || fields.size === 0) return Buffer.byteLength(stringifyJsonLine(value), "utf8");
	// A null-prototype stand-in: an own `__proto__` key of a foreign trace stays data.
	const standIn: Record<string, unknown> = Object.create(null);
	let extra = 0;
	for (const key of Object.keys(trace as object)) {
		const bytes = fields.get(key);
		if (bytes === undefined) {
			standIn[key] = (trace as Record<string, unknown>)[key];
		} else {
			standIn[key] = null;
			extra += bytes - "null".length;
		}
	}
	const measured = { ...(value as object), details: { ...(details as object), trace: standIn } };
	return Buffer.byteLength(stringifyJsonLine(measured), "utf8") + extra;
}

/** Whether `holder[key]` is a trace field in a spill file whose text persistence leaves verbatim (see {@link ImageSpillStore.spillShellTrace}). */
export function isSpilledJsonField(holder: object, key: string): boolean {
	return spilledJsonFields.get(holder)?.has(key) === true;
}

/** Length of the string behind a spilled payload, or `undefined` when `value` is not a spilled payload. */
export function spilledImageLength(value: unknown): number | undefined {
	return typeof value === "object" && value !== null ? spilledPayloads.get(value)?.length : undefined;
}

/** Whether `value` is a payload object whose `data` lives in a spill file. Reading `data` of such an object reads the file. */
export function isSpilledImagePayload(value: unknown): boolean {
	return spilledImageLength(value) !== undefined;
}

const finalizer = new FinalizationRegistry<number>(fd => {
	try {
		closeSync(fd);
	} catch {
		// Already closed or invalid: nothing left to release.
	}
});

export interface ImageSpillOptions {
	/** Spill shell traces (`details.trace`); default: unless `PI_TRACE_SPILL=0`. */
	traces?: boolean;
	/** Throw instead of keeping the bytes in memory when a spill cannot be written. Tests opt in; production never throws here. */
	strict?: boolean;
	/** Free space the temp volume must keep after a spill; below it the bytes stay in memory (the journal append needs the room more). */
	minFreeBytes?: number;
	/** Strings shorter than this stay on the heap. */
	minChars?: number;
	/** Directory for the anonymous spill file; default `os.tmpdir()`. */
	dir?: string;
}

/** The default free-space floor of the volume holding the spill file. */
export const IMAGE_SPILL_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

/** Whether spilling is enabled for this process; `PI_IMAGE_SPILL=0` keeps every payload in memory. */
export function imageSpillEnabled(): boolean {
	return Bun.env.PI_IMAGE_SPILL !== "0";
}

/** Whether shell traces are spilled with the images; `PI_TRACE_SPILL=0` keeps them in memory. */
export function traceSpillEnabled(): boolean {
	return Bun.env.PI_TRACE_SPILL !== "0";
}

/** A new store for one session's entries, or `undefined` when spilling is off. `PI_IMAGE_SPILL_STRICT=1` (tests) makes a failed spill throw. */
export function createImageSpillStore(): ImageSpillStore | undefined {
	return imageSpillEnabled() ? new ImageSpillStore({ strict: Bun.env.PI_IMAGE_SPILL_STRICT === "1" }) : undefined;
}

/**
 * Append-only spill file owned by one session. The file is unlinked right after it is created, so no path can be moved,
 * truncated or reached by another process, and nothing is left behind after a crash.
 */
export class ImageSpillStore {
	readonly #strict: boolean;
	readonly #traces: boolean;
	readonly #minChars: number;
	readonly #dir: string;
	readonly #minFreeBytes: number;
	#fd: number | undefined;
	#size = 0;
	#failed = false;
	#spilledBytes = 0;
	#spilledCount = 0;
	#traceBytes = 0;
	#traceFields = 0;
	#deferred: Array<DeferredTrace | undefined> = [];
	#deferredNext = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#lastQueuedAt = 0;
	#reads = 0;

	constructor(options: ImageSpillOptions = {}) {
		this.#strict = options.strict ?? false;
		this.#traces = options.traces ?? traceSpillEnabled();
		this.#minFreeBytes = options.minFreeBytes ?? IMAGE_SPILL_MIN_FREE_BYTES;
		this.#minChars = options.minChars ?? IMAGE_SPILL_MIN_CHARS;
		this.#dir = options.dir ?? os.tmpdir();
	}

	/**
	 * Image payloads and bytes moved out of the heap, trace fields and their bytes, the spill file's size, and how many
	 * payloads or fields were read back.
	 */
	get stats(): {
		count: number;
		bytes: number;
		traceFields: number;
		traceBytes: number;
		fileBytes: number;
		reads: number;
	} {
		return {
			count: this.#spilledCount,
			bytes: this.#spilledBytes,
			traceFields: this.#traceFields,
			traceBytes: this.#traceBytes,
			fileBytes: this.#size,
			reads: this.#reads,
		};
	}

	#open(): number {
		if (this.#fd !== undefined) return this.#fd;
		const file = path.join(this.#dir, `omp-image-spill-${process.pid}-${crypto.randomUUID()}`);
		const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
		try {
			unlinkSync(file);
		} catch (error) {
			closeSync(fd);
			throw error;
		}
		finalizer.register(this, fd, this);
		this.#fd = fd;
		return fd;
	}

	#write(data: string): SpillRef {
		const bytes = Buffer.from(data, "latin1");
		if (bytes.length !== data.length) throw new ImageSpillError("payload is not single-byte text");
		return this.#writeBytes(bytes);
	}

	#writeBytes(bytes: Buffer): SpillRef {
		const fs = statfsSync(this.#dir);
		if (fs.bavail * fs.bsize - bytes.length < this.#minFreeBytes)
			throw new ImageSpillError("not enough free space for the image spill");
		const fd = this.#open();
		const offset = this.#size;
		let written = 0;
		while (written < bytes.length) {
			const n = writeSync(fd, bytes, written, bytes.length - written, offset + written);
			if (n <= 0) throw new ImageSpillError("spill write made no progress");
			written += n;
		}
		this.#size = offset + bytes.length;
		return { offset, length: bytes.length, digest: Bun.hash(bytes) };
	}

	/**
	 * Close the spill file now. Only for a store whose payloads are all unreachable (a discarded probe load): every later
	 * read of one of its payloads throws.
	 */
	close(): void {
		this.cancelDeferred();
		const fd = this.#fd;
		if (fd === undefined) return;
		this.#fd = undefined;
		finalizer.unregister(this);
		closeSync(fd);
	}

	/** Read a spilled string back, verified against its digest. */
	read(ref: SpillRef): string {
		return this.#readBytes(ref).toString("latin1");
	}

	#readBytes(ref: SpillRef): Buffer {
		const fd = this.#fd;
		if (fd === undefined) throw new ImageSpillError("image spill file is not open");
		this.#reads++;
		const bytes = Buffer.allocUnsafe(ref.length);
		let filled = 0;
		try {
			while (filled < ref.length) {
				const n = readSync(fd, bytes, filled, ref.length - filled, ref.offset + filled);
				if (n === 0) break;
				filled += n;
			}
		} catch (error) {
			throw new ImageSpillError(`image spill read failed at ${ref.offset}+${ref.length}`, { cause: error });
		}
		if (filled !== ref.length) {
			throw new ImageSpillError(`image spill truncated at ${ref.offset}: wanted ${ref.length}, found ${filled}`);
		}
		if (Bun.hash(bytes) !== ref.digest) {
			throw new ImageSpillError(`image spill digest mismatch at ${ref.offset}+${ref.length}`);
		}
		return bytes;
	}

	/**
	 * Move `holder[key]` (an ASCII string, in practice base64) into the spill file and leave a getter that reads it back. Returns whether the
	 * string left the heap; `false` leaves `holder` exactly as it was. Assigning to the property afterwards turns it back
	 * into a plain data property.
	 */
	spill(holder: object, key: string, data: string): boolean {
		if (this.#failed || data.length < this.#minChars) return false;
		// ASCII only: written as Latin-1 it reads back as the same string. Base64 always is, and so is the persisted tail of a
		// truncated one ("...[Session persistence truncated large content]"). Anything else stays on the heap.
		if (Buffer.byteLength(data, "utf8") !== data.length) return false;
		let ref: SpillRef;
		try {
			ref = this.#write(data);
		} catch (error) {
			if (this.#strict)
				throw error instanceof ImageSpillError
					? error
					: new ImageSpillError("image spill write failed", { cause: error });
			this.#failed = true;
			logger.warn("Image spill unavailable; screenshots stay in memory", { error: String(error) });
			return false;
		}
		const store = this;
		Object.defineProperty(holder, key, {
			enumerable: true,
			configurable: true,
			get() {
				return store.read(ref);
			},
			set(value: unknown) {
				spilledPayloads.delete(holder);
				Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
			},
		});
		spilledPayloads.set(holder, { store, length: ref.length });
		this.#spilledBytes += ref.length;
		this.#spilledCount++;
		return true;
	}

	/**
	 * Spill every image payload under `root` that persistence writes inline: objects with an ASCII string `data` and
	 * `type: "image"` or an `image/*` `mimeType`, outside the positions persistence moves to the blob store (see
	 * {@link isExternalizableImagePosition}), and not the objects in `keep`. Walks plain objects and arrays only, and skips what it cannot read.
	 * Returns how many payloads left the heap.
	 */
	spillImagePayloads(
		root: unknown,
		isExternalizablePosition: (value: object, key: string | undefined) => boolean,
		keep?: ReadonlySet<object>,
	): number {
		let spilled = 0;
		const seen = new WeakSet<object>();
		const visit = (value: unknown, key: string | undefined, depth: number): void => {
			if (typeof value !== "object" || value === null || depth > MAX_SEARCH_DEPTH || seen.has(value)) return;
			if (isSpilledImagePayload(value) || keep?.has(value)) return;
			seen.add(value);
			if (Array.isArray(value)) {
				for (let i = 0; i < value.length; i++) visit(value[i], key, depth + 1);
				return;
			}
			const proto = Object.getPrototypeOf(value);
			if (proto !== Object.prototype && proto !== null) return;
			try {
				const record = value as Record<string, unknown>;
				const data = Object.getOwnPropertyDescriptor(record, "data");
				if (data && "value" in data && typeof data.value === "string" && data.value.length >= this.#minChars) {
					const { type, mimeType } = record;
					const imageLike =
						type === "image" || (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("image/"));
					if (imageLike && data.configurable && data.writable && !isExternalizablePosition(value, key)) {
						if (this.spill(value, "data", data.value)) spilled++;
					}
				}
				for (const childKey of Object.keys(record)) {
					const desc = Object.getOwnPropertyDescriptor(record, childKey);
					if (desc && "value" in desc) visit(desc.value, childKey, depth + 1);
				}
			} catch (error) {
				if (error instanceof ImageSpillError) throw error;
				// An exotic object (hostile getter, revoked proxy): leave it and everything under it in memory.
			}
		};
		visit(root, undefined, 0);
		return spilled;
	}

	/**
	 * Spill the `history` and `units` arrays of a finished bash result's `trace` as JSON text, each behind a getter that parses
	 * it back (`JSON.parse(JSON.stringify(x))` serializes to the text it came from, so pages, journal lines and exports keep
	 * their bytes). Only a plain object with a numeric `v` and array `units` qualifies, only a field whose text is
	 * {@link TRACE_SPILL_MIN_CHARS} or longer, and only when `isInert(value)` says persistence would write the text verbatim
	 * (so the persistence walkers may skip the field; see {@link isSpilledJsonField}). Returns how many fields left the heap.
	 */
	spillShellTrace(trace: unknown, isInert: (value: unknown) => boolean): number {
		if (!this.#traces || this.#failed || typeof trace !== "object" || trace === null || Array.isArray(trace))
			return 0;
		const proto = Object.getPrototypeOf(trace);
		if (proto !== Object.prototype && proto !== null) return 0;
		let spilled = 0;
		try {
			const record = trace as Record<string, unknown>;
			// `units` is an array, or already a spilled getter (a `history` assigned back to a plain value is spilled again).
			if (
				typeof record.v !== "number" ||
				!(
					Array.isArray(Object.getOwnPropertyDescriptor(record, "units")?.value) ||
					isSpilledJsonField(record, "units")
				)
			)
				return 0;
			for (const key of TRACE_SPILL_FIELDS) {
				const desc = Object.getOwnPropertyDescriptor(record, key);
				if (!desc || !("value" in desc) || !Array.isArray(desc.value) || !desc.configurable || !desc.writable)
					continue;
				if (this.#spillJson(record, key, desc.value, isInert)) spilled++;
			}
		} catch (error) {
			if (error instanceof ImageSpillError) throw error;
			// An exotic object (hostile getter, revoked proxy): leave it in memory.
		}
		return spilled;
	}

	/**
	 * Queue a trace for {@link spillShellTrace} instead of spilling it now: the work runs in slices of at most
	 * {@link DEFER_SLICE_MS}, only after the host has been quiet for {@link DEFER_QUIET_MS} (see {@link withSpillActivity}),
	 * so opening a session costs nothing extra. Until then the trace is an ordinary object.
	 */
	deferShellTrace(trace: unknown, isInert: (value: unknown) => boolean): void {
		if (!this.#traces || this.#failed) return;
		this.#deferred.push({ trace, isInert });
		// A load still queuing entries is not quiet either.
		this.#lastQueuedAt = performance.now();
		this.#scheduleDrain(DEFER_QUIET_MS);
	}

	#scheduleDrain(delay: number): void {
		if (this.#timer !== undefined) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const now = performance.now();
			const quietFor = Math.min(quietForMs(now), now - this.#lastQueuedAt);
			if (quietFor < DEFER_QUIET_MS) return this.#scheduleDrain(DEFER_QUIET_MS - quietFor + 1);
			this.#drain(DEFER_SLICE_MS);
			if (this.#deferredNext < this.#deferred.length) this.#scheduleDrain(0);
		}, delay);
		this.#timer.unref?.();
	}

	/** Spill queued traces for up to `budgetMs`; failures are logged, never thrown into a timer. */
	#drain(budgetMs: number): void {
		const start = performance.now();
		while (this.#deferredNext < this.#deferred.length && performance.now() - start < budgetMs) {
			const item = this.#deferred[this.#deferredNext];
			this.#deferred[this.#deferredNext++] = undefined;
			if (!item) continue;
			try {
				this.spillShellTrace(item.trace, item.isInert);
			} catch (error) {
				logger.warn("Deferred trace spill failed; the trace stays in memory", { error: String(error) });
			}
		}
		if (this.#deferredNext >= this.#deferred.length) {
			this.#deferred = [];
			this.#deferredNext = 0;
		}
	}

	/** Spill every queued trace now. Tests, and callers about to release the store. */
	flushDeferred(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#drain(Number.POSITIVE_INFINITY);
	}

	/** Drop the queue: the entries it names are being released. */
	cancelDeferred(): void {
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#deferred = [];
		this.#deferredNext = 0;
	}

	#spillJson(
		holder: Record<string, unknown>,
		key: string,
		value: unknown[],
		isInert: (value: unknown) => boolean,
	): boolean {
		const text = JSON.stringify(value);
		if (text.length < TRACE_SPILL_MIN_CHARS || !isInert(value)) return false;
		let ref: SpillRef;
		try {
			ref = this.#writeBytes(Buffer.from(text, "utf8"));
		} catch (error) {
			if (this.#strict)
				throw error instanceof ImageSpillError
					? error
					: new ImageSpillError("image spill write failed", { cause: error });
			this.#failed = true;
			logger.warn("Image spill unavailable; traces stay in memory", { error: String(error) });
			return false;
		}
		const store = this;
		Object.defineProperty(holder, key, {
			enumerable: true,
			configurable: true,
			get() {
				return JSON.parse(store.#readBytes(ref).toString("utf8"));
			},
			set(next: unknown) {
				spilledJsonFields.get(holder)?.delete(key);
				Object.defineProperty(holder, key, { value: next, writable: true, enumerable: true, configurable: true });
			},
		});
		let fields = spilledJsonFields.get(holder);
		if (!fields) spilledJsonFields.set(holder, (fields = new Map()));
		fields.set(key, Buffer.byteLength(escapeJsonLineBreakers(text), "utf8"));
		this.#traceBytes += ref.length;
		this.#traceFields++;
		return true;
	}

	/** The spill file's descriptor, once opened. Tests use it to damage the file; nothing else should. */
	get descriptor(): number | undefined {
		return this.#fd;
	}

	/** Size of the spill file on disk, for tests and diagnostics. */
	fileBytes(): number {
		return this.#fd === undefined ? 0 : fstatSync(this.#fd).size;
	}
}
