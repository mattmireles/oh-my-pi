/**
 * Wire contract of one managed child that runs on another Mac (Borg Plan 080G, `remoteChild: 1`).
 *
 * The parent engine issues a **grant** after the routing policy authorized the item. The grant crosses
 * every hop as the exact JSON string the parent produced, named by the SHA-256 of its bytes, so no
 * host re-encodes it and every later frame can name the whole scope by that digest. The bulky
 * payload (role, assignment, schema) and image bytes travel beside it and are bound by hash.
 *
 * Two legs share these shapes:
 * - parent engine ↔ its host: `host_exec_request` ops `place`, `child`, `reconcile` (`./host-exec`);
 * - target host ↔ target engine: `start_remote_child`, `cancel_remote_child` and the
 *   `remote_child_event` / `remote_child_result` frames (`./rpc-remote-child`).
 *
 * BorgMac's twin is `OmpKit/OmpRemoteChild.swift`; Borg's fleet relay carries the same grant string
 * (`packages/protocol/src/remote-child.ts`). Change all three together.
 */
import { createHash } from "node:crypto";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ServedRoute } from "../../task/managed/types";
import type {
	AgentSource,
	NestedRepoPatch,
	StructuredSubagentOutput,
	StructuredSubagentSchemaMode,
} from "../../task/task-details";
import type { WritePolicy } from "../../task/write-policy";

/** Capability in `ready` and `get_state`; the host opts in through its `enabled` reply. */
export const REMOTE_CHILD_VERSION = 1;

/** Bounds shared with BorgMac and the relay. A larger child stays on the parent's Mac. */
export const REMOTE_CHILD_LIMITS = {
	grantBytes: 16 * 1024,
	payloadBytes: 1024 * 1024,
	attachments: 4,
	attachmentBytes: 10 * 1024 * 1024,
	/** Root and nested patches of one result together. */
	patchBytes: 4 * 1024 * 1024,
	outputBytes: 500_000,
	/** How long after issue a target may still admit the grant (clone and memory wait included). */
	admissionMs: 15 * 60_000,
} as const;

export const REMOTE_CHILD_IMAGE_MIMES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);

/** One original image, bound by the hash of its decoded bytes. */
export interface RemoteChildAttachment {
	mime: string;
	bytes: number;
	sha256: string;
}

/** Everything a target may do for one attempt. It can only narrow what the parent was allowed. */
export interface RemoteChildGrant {
	v: 1;
	/** One child of one attempt; stable across its revivals. */
	requestKey: string;
	/** 1 for the first turn, one more for each revival. */
	generation: number;
	/** Parent root session: the only place the result may go. */
	root: string;
	call: string;
	item: string;
	attempt: number;
	childId: string;
	agent: string;
	/** Host and repository the parent's host chose; the target host states its own in the binding. */
	host: string;
	repository: string;
	/** Commit the prepared worktree must stand at. */
	base: string;
	/** Working directory below the repository root (`""` = the root). */
	subdir: string;
	harness: "omp" | "antigravity";
	route: string;
	/** Absent only for a model without effort levels. */
	level?: string;
	/** Exact tool allowlist, or null when the parent role has none. */
	tools: string[] | null;
	readOnly: boolean;
	writePolicy: Exclude<WritePolicy, "read-only-delegate">;
	/** Epoch ms after which the target refuses to start this grant. */
	expiresAt: number;
	/** SHA-256 of the payload string. */
	payload: string;
	attachments: RemoteChildAttachment[];
	/** Wall-clock cap of the turn; 0 = none. */
	maxRuntimeMs?: number;
}

/** The parent's resolved role, so a target never substitutes its own definition of the same name. */
export interface RemoteChildAgent {
	name: string;
	description: string;
	systemPrompt: string;
	/** Where the parent found it; only a bundled reviewer or scout is read-only by name. */
	source: AgentSource;
	mcp?: string[];
	skills?: string[];
	autoloadSkills?: string[];
	readSummarize?: boolean;
	memory?: boolean;
}

/** What the child is asked to do. Bound to the grant by hash, never authority itself. */
export interface RemoteChildPayload {
	agent: RemoteChildAgent;
	/** May be empty only with attachments. */
	assignment: string;
	/** Spellings of the repository root on the parent's Mac; the target replaces each with its own worktree. */
	sourceRoots: string[];
	context?: string;
	steps?: string[];
	solutionSpace?: string;
	plan?: { path: string; content: string };
	outputSchema?: { schema: unknown; mode: StructuredSubagentSchemaMode };
	enableLsp: boolean;
}

/** Image bytes beside the grant, in manifest order. */
export interface RemoteChildImage {
	mimeType: string;
	data: string;
}

/** The target's own live offer, proved before spend. Its pool token is local to that Mac. */
export interface RemoteChildAdmission {
	route: string;
	level?: string;
	pool: string | null;
}

/**
 * How a remote turn ended. `unconfirmed` comes only from the parent's host when it lost the target;
 * it is never a failure and never frees the attempt for a replacement.
 */
export type RemoteChildStatus = "completed" | "failed" | "cancelled" | "interrupted" | "unconfirmed";

/** Terminal evidence, produced by the target engine and forwarded unchanged. */
export interface RemoteChildOutcome {
	status: RemoteChildStatus;
	/** False only when the target proves no provider request was sent. */
	spendPossible: boolean;
	/** The target child's native session. */
	sessionId?: string;
	admission?: RemoteChildAdmission;
	served?: ServedRoute | null;
	configuredRoute?: string;
	output?: string;
	truncated?: boolean;
	error?: string;
	structuredOutput?: StructuredSubagentOutput;
	requests?: number;
	tokens?: number;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Changes since the state the parent last received (generation 1: since `base`). */
	patch?: string;
	nestedPatches?: NestedRepoPatch[];
}

const HEX64 = /^[a-f0-9]{64}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
/** One Fleet token (`packages/protocol/src/fleet-schema.ts`). */
const TOKEN = /^[A-Za-z0-9_.:-]{1,256}$/;
/** `isRepoHost` and `isRepoAlias` (`packages/protocol/src/repos.ts`). */
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REPOSITORY = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
/** An id `AgentOutputManager` hands out, which may start with `_` or `-`; it names files, so never with a dot. */
const CHILD_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const TOOL = /^[A-Za-z0-9_.:*-]{1,128}$/;
const MAX_TOOLS = 128;
const EFFORTS: ReadonlySet<string> = new Set(STANDARD_EFFORTS);

type Check = (value: unknown) => boolean;
const text =
	(max: number, min = 1): Check =>
	value =>
		typeof value === "string" && value.length >= min && value.length <= max && !value.includes("\0");
const int =
	(min: number, max = Number.MAX_SAFE_INTEGER): Check =>
	value =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const match =
	(pattern: RegExp): Check =>
	value =>
		typeof value === "string" && pattern.test(value);
const bool: Check = value => typeof value === "boolean";
const listOf =
	(check: Check, max: number): Check =>
	value =>
		Array.isArray(value) && value.length <= max && value.every(check);

/** Exact shape: an unknown key is a refusal, never ignored. */
function shape(value: unknown, required: Record<string, Check>, optional: Record<string, Check> = {}): boolean {
	if (!isRecord(value)) return false;
	for (const key in required) if (!Object.hasOwn(value, key) || !required[key]!(value[key])) return false;
	for (const key of Object.keys(value)) {
		if (Object.hasOwn(required, key)) continue;
		if (!Object.hasOwn(optional, key) || !optional[key]!(value[key])) return false;
	}
	return true;
}

/** Plain segments only, as the relay's `relativePath` (`packages/protocol/src/fleet-schema.ts`) reads them. */
const relativePath: Check = value =>
	typeof value === "string" &&
	value.length <= 4096 &&
	!/[\\\x00-\x1f]/.test(value) &&
	value.split("/").every(part => part !== "" && part !== "." && part !== "..");

const attachment: Check = value =>
	shape(value, {
		mime: mime => typeof mime === "string" && REMOTE_CHILD_IMAGE_MIMES.has(mime),
		bytes: int(1, REMOTE_CHILD_LIMITS.attachmentBytes),
		sha256: match(HEX64),
	});

function isGrant(value: unknown): value is RemoteChildGrant {
	return (
		shape(
			value,
			{
				v: v => v === REMOTE_CHILD_VERSION,
				requestKey: match(UUID),
				generation: int(1, 1_000),
				root: match(TOKEN),
				call: text(512),
				item: text(128),
				attempt: int(1),
				childId: match(CHILD_ID),
				// A role's own `name`, which its author may write with spaces or in any script.
				agent: text(128),
				host: match(HOST),
				repository: match(REPOSITORY),
				base: match(COMMIT),
				subdir: value => value === "" || relativePath(value),
				harness: harness => harness === "omp" || harness === "antigravity",
				route: text(512),
				tools: tools => tools === null || listOf(match(TOOL), MAX_TOOLS)(tools),
				readOnly: bool,
				writePolicy: policy => policy === "read-write" || policy === "read-only-strict",
				expiresAt: int(1),
				payload: match(HEX64),
				attachments: listOf(attachment, REMOTE_CHILD_LIMITS.attachments),
			},
			{ level: level => typeof level === "string" && EFFORTS.has(level), maxRuntimeMs: int(0) },
		) &&
		isRecord(value) &&
		(value.harness === "antigravity") === String(value.route).startsWith("acp:antigravity/") &&
		(value.harness === "antigravity" || !String(value.route).startsWith("acp:")) &&
		// Strict read-only is a promise about the whole child, so it can never carry a writer.
		(value.writePolicy !== "read-only-strict" || value.readOnly === true)
	);
}

/** Lowercase SHA-256 of a string's UTF-8 bytes or of raw bytes. */
export function remoteChildDigest(bytes: string | Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The grant named by `digest`, or undefined when its bytes, size or any field is not exactly valid. */
export function parseRemoteChildGrant(bytes: unknown, digest: unknown): RemoteChildGrant | undefined {
	if (
		typeof bytes !== "string" ||
		bytes.length > REMOTE_CHILD_LIMITS.grantBytes ||
		Buffer.byteLength(bytes) > REMOTE_CHILD_LIMITS.grantBytes ||
		remoteChildDigest(bytes) !== digest
	)
		return undefined;
	try {
		const parsed: unknown = JSON.parse(bytes);
		return isGrant(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

const names = listOf(text(256), 256);

/** The payload `grant` binds, or undefined. */
export function parseRemoteChildPayload(bytes: unknown, grant: RemoteChildGrant): RemoteChildPayload | undefined {
	if (
		typeof bytes !== "string" ||
		bytes.length > REMOTE_CHILD_LIMITS.payloadBytes ||
		Buffer.byteLength(bytes) > REMOTE_CHILD_LIMITS.payloadBytes ||
		remoteChildDigest(bytes) !== grant.payload
	)
		return undefined;
	const max = REMOTE_CHILD_LIMITS.payloadBytes;
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes);
	} catch {
		return undefined;
	}
	const valid = shape(
		parsed,
		{
			agent: agent =>
				shape(
					agent,
					{
						name: name => name === grant.agent,
						description: text(max, 0),
						systemPrompt: text(max, 0),
						source: source => source === "bundled" || source === "user" || source === "project",
					},
					{ mcp: names, skills: names, autoloadSkills: names, readSummarize: bool, memory: bool },
				),
			assignment: text(max, grant.attachments.length > 0 ? 0 : 1),
			sourceRoots: listOf(root => text(4096, 2)(root) && String(root).startsWith("/"), 4),
			enableLsp: bool,
		},
		{
			context: text(max),
			steps: listOf(text(max), 64),
			solutionSpace: text(max),
			plan: plan => shape(plan, { path: text(4096), content: text(max, 0) }),
			outputSchema: schema =>
				shape(schema, { schema: () => true, mode: mode => mode === "strict" || mode === "permissive" }),
		},
	);
	return valid ? (parsed as RemoteChildPayload) : undefined;
}

/** Images whose decoded bytes are exactly the grant's manifest, in order, or undefined. */
export function parseRemoteChildImages(value: unknown, grant: RemoteChildGrant): RemoteChildImage[] | undefined {
	if (!Array.isArray(value) || value.length !== grant.attachments.length) return undefined;
	for (const [index, image] of value.entries()) {
		const expected = grant.attachments[index]!;
		if (!shape(image, { mimeType: mime => mime === expected.mime, data: data => typeof data === "string" }))
			return undefined;
		const { data } = image as RemoteChildImage;
		// Reject by length before decoding; base64 is 4 characters per 3 bytes.
		if (data.length !== Math.ceil(expected.bytes / 3) * 4) return undefined;
		const bytes = Buffer.from(data, "base64");
		if (bytes.byteLength !== expected.bytes || remoteChildDigest(bytes) !== expected.sha256) return undefined;
	}
	return value as RemoteChildImage[];
}

const served: Check = value =>
	value === null ||
	shape(
		value,
		{ route: text(512) },
		{
			level: text(32),
			isFallback: bool,
			attestation: kind => kind === "native-stream" || kind === "runtime-readback",
			rawStopReason: reason => reason === null || text(128)(reason),
			pool: pool => pool === null || text(512)(pool),
		},
	);

/** The target's offer proof in `admitted` and terminal frames. */
export function isRemoteChildAdmission(value: unknown): value is RemoteChildAdmission {
	return shape(value, { route: text(512), pool: pool => pool === null || text(512)(pool) }, { level: text(32) });
}

const count = int(0);

/** Structural and size guard for a terminal; identity is checked by the caller through the digest. */
export function isRemoteChildOutcome(value: unknown): value is RemoteChildOutcome {
	const max = REMOTE_CHILD_LIMITS.patchBytes;
	if (
		!shape(
			value,
			{
				status: status =>
					status === "completed" ||
					status === "failed" ||
					status === "cancelled" ||
					status === "interrupted" ||
					status === "unconfirmed",
				spendPossible: bool,
			},
			{
				sessionId: text(256),
				admission: isRemoteChildAdmission,
				served,
				configuredRoute: text(512),
				output: text(REMOTE_CHILD_LIMITS.outputBytes, 0),
				truncated: bool,
				error: text(16 * 1024),
				structuredOutput: isRecord,
				requests: count,
				tokens: count,
				usage: usage => shape(usage, { input: count, output: count, cacheRead: count, cacheWrite: count }),
				patch: patch => typeof patch === "string" && patch.length <= max,
				nestedPatches: listOf(
					nested =>
						shape(nested, {
							relativePath,
							patch: patch => typeof patch === "string" && patch.length <= max,
						}),
					64,
				),
			},
		)
	)
		return false;
	const outcome = value as RemoteChildOutcome;
	let bytes = outcome.patch ? Buffer.byteLength(outcome.patch) : 0;
	for (const nested of outcome.nestedPatches ?? []) bytes += Buffer.byteLength(nested.patch);
	return bytes <= max;
}
