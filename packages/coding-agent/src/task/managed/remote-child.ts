/**
 * Managed children on another Mac, both ends of the engine side (Borg Plan 080G, `remoteChild: 1`).
 *
 * Parent end. The policy decides first, exactly as for a local child, and the parent keeps the holds,
 * the journal attempt and the one settlement. {@link placeManagedChildren} then asks the host where
 * each child that needs only a commit should run, before any native preparation, isolation copy or
 * worktree exists. {@link runRemoteChild} sends one exact grant and turns the target's proof back into
 * a `SingleResult` that succeeds only once its evidence verifies, so no caller applies or revives
 * anything else. {@link reconcileRemoteChildren} and {@link retireLateRemote} end attempts whose reply was lost.
 *
 * Target end. {@link authorizeGrantedChild} answers the batch barrier from the grant and this Mac's own
 * live offers instead of calling the policy: the parent already holds the reservation.
 *
 * A child is never moved silently: what cannot leave stays local under the same authorization, and a
 * host refusal stops the batch before spend. Nothing here falls back to unmanaged work.
 *
 * Callers: `./dispatch`, `../structured-subagent`, `modes/rpc/rpc-mode`, `modes/rpc/rpc-remote-child`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { buildWireReferenceResolver } from "../../atoms/session-refs";
import { formatWireReference, scanWireReferences } from "../../atoms/wire-reference";
import { intersectMCPServers } from "../../mcp/server-scope";
import type { RemoteChildClient, RpcHostExecPlacedReply } from "../../modes/rpc/host-exec";
import {
	parseRemoteChildGrant,
	parseRemoteChildImages,
	parseRemoteChildPayload,
	REMOTE_CHILD_LIMITS,
	remoteChildDigest,
	type RemoteChildAdmission,
	type RemoteChildAttachment,
	type RemoteChildGrant,
	type RemoteChildOutcome,
	type RemoteChildPayload,
} from "../../modes/rpc/remote-child";
import { isBlobRef } from "../../session/blob-store";
import type { ToolSession } from "../../tools";
import type { ExecutorOptions } from "../executor";
import { persistNestedPatches } from "../isolation-runner";
import { isReadOnlyAgent } from "../read-only-policy";
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from "../structured-subagent";
import type { SingleResult } from "../task-details";
import { getRepoRoot } from "../worktree";
import { authorizationsFromAnswer, authorizedSelector, type DispatchContext } from "./authorization";
import { judgeServing } from "./evidence";
import { baseFailure } from "./host-exec-runner";
import type { AttemptRemote, ManagedAttempt } from "./journal";
import { isHostTaskOffer, isNativeAgyReadOnlyCandidate } from "./offers";
import { ManagedRoutingError } from "./policy";
import type { ManagedRoot } from "./roots";
import { type ManagedRouteAuthorization, SPECIALIST_AGENTS } from "./types";

/**
 * How long a cancelled child may take to prove it stopped. Past this its end is unconfirmed: the
 * caller gets control back, and the attempt stays claimed until the host reads the child back.
 */
export const REMOTE_CANCEL_GRACE_MS = 30_000;

/** Resources that exist only in this session or on this Mac. */
const LOCAL_URL = /\b(?:agent|attachment|conflict|history|local|mcp|memory|proc|security|session):\/{1,2}\S/i;
/** A secret placeholder resolves only through this session's vault. */
const SECRET_REFERENCE = /\$\$SEC[1-9]\d*\$\$/;
const PATH_TOKEN = /(?:^|[\s"'`(=<])((?:~\/|\/)[^\s"'`<>()|]+)/g;
/** Paths every Mac has; naming one is not a dependency on this Mac's files. */
const SYSTEM_PATH = /^\/(?:Applications|Library|System|bin|dev|etc|opt|sbin|usr)(?:\/|$)/;

/** Every text the child will read as its assignment. */
function requestTexts(request: StructuredSubagentRequest): string[] {
	return [request.assignment, request.context, request.solutionSpace, ...(request.steps ?? [])].filter(
		(value): value is string => value !== undefined && value !== "",
	);
}

/** A file this Mac holds outside the repository (`repoRoot`, a real path) that the assignment names, if any. */
function namedLocalFile(texts: readonly string[], repoRoot: string): string | undefined {
	for (const value of texts) {
		for (const match of value.matchAll(PATH_TOKEN)) {
			// `path:12-40`, `path,` and `path.` all name `path`.
			const token = match[1]!.replace(/(?::[\d,+-]+)?[.,;:!?]*$/, "");
			const file = token.startsWith("~/") ? path.join(os.homedir(), token.slice(2)) : token;
			if (file === "/" || SYSTEM_PATH.test(file)) continue;
			let real: string;
			try {
				real = fs.realpathSync.native(file);
			} catch {
				continue;
			}
			const relative = path.relative(repoRoot, real);
			if (relative.startsWith("..") || path.isAbsolute(relative)) return token;
		}
	}
	return undefined;
}

/** Whether the child may change files, from the role the parent resolved. */
function isReader(policy: EffectiveSubagentPolicy, request: StructuredSubagentRequest): boolean {
	return isReadOnlyAgent(policy.effectiveAgent) || isNativeAgyReadOnlyCandidate(policy, request);
}

/** The committed state a child can start from anywhere. */
interface CommittedBase {
	/** Real path. */
	repoRoot: string;
	/** Every spelling of it this session uses. */
	repoRoots: string[];
	base: string;
	subdir: string;
	dirty: boolean;
}

async function committedBase(cwd: string): Promise<CommittedBase | undefined> {
	try {
		const root = await getRepoRoot(cwd);
		const repoRoot = fs.realpathSync.native(root);
		const repo = vcs.requireGit(root);
		const [base, dirty] = await Promise.all([repo.headSha(), repo.isDirty()]);
		if (!base) return undefined;
		const subdir = path.relative(repoRoot, fs.realpathSync.native(cwd));
		return {
			repoRoot,
			repoRoots: [...new Set([repoRoot, root])],
			base,
			subdir: subdir.split(path.sep).join("/"),
			dirty,
		};
	} catch {
		return undefined;
	}
}

/**
 * Why this child needs something only its parent's Mac has, or undefined when a commit is enough.
 * Decided from the request and the resolved role, never from what the model claims about itself: the
 * one thing it may declare, `independent`, only waives this checkout's uncommitted changes.
 */
function parentBoundReason(
	session: ToolSession,
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
	tree: CommittedBase | undefined,
): string | undefined {
	if ((session.taskDepth ?? 0) !== 0 || session.systemJob) return "it belongs to a nested or system job";
	if (Object.hasOwn(SPECIALIST_AGENTS, policy.agentName)) return "it needs a live screen or browser";
	if (policy.planMode) return "it works on this session's plan";
	if (request.customTools?.length || request.usesSessionTools || request.workPoolYieldItems)
		return "it calls tools in this session's kernel";
	if (session.restrictToolNames && session.writePolicy === "read-write")
		return "its tools are limited by this session";
	const reader = isReader(policy, request);
	if (!reader && !policy.isIsolated) return "it edits this working tree";
	if (!policy.isIsolated && session.additionalDirectories?.length) return "it reads this session's extra directories";
	if (policy.isIsolated && policy.applyChanges && policy.mergeMode === "branch")
		return "its commits merge into this repository";
	if (!tree) return "there is no commit to start from";
	if (tree.dirty && request.independent !== true) return "this checkout has uncommitted changes";
	const texts = requestTexts(request);
	for (const value of texts) {
		if (LOCAL_URL.test(value)) return "its assignment names a resource of this session";
		if (SECRET_REFERENCE.test(value)) return "its assignment names a secret of this session";
	}
	// Role, schema and escaping need room too; a quarter of the bound is far beyond any real assignment.
	if (texts.reduce((sum, value) => sum + value.length, 0) > REMOTE_CHILD_LIMITS.payloadBytes / 4)
		return "its assignment is too large to send";
	const file = namedLocalFile(texts, tree.repoRoot);
	return file ? `its assignment names ${file} on this Mac` : undefined;
}

/** One authorized item on its way through the barrier. */
export interface PlaceableChild {
	request: StructuredSubagentRequest;
	policy: EffectiveSubagentPolicy;
	authorization: ManagedRouteAuthorization;
}

/**
 * Ask the host where each authorized child runs. Children that need this Mac are not offered. Returns
 * one entry per child, `undefined` = stay here. Any refusal or failure throws with every placement
 * given back: the whole batch is still before spend.
 */
export async function placeManagedChildren(
	root: ManagedRoot,
	session: ToolSession,
	children: readonly PlaceableChild[],
	signal?: AbortSignal,
): Promise<Array<ManagedRouteAuthorization["remote"]>> {
	const client = root.hostExec?.remote;
	if (!client || children.length === 0) return children.map(() => undefined);
	const tree = await committedBase(session.cwd);
	const outcomes = await Promise.allSettled(
		children.map(async ({ request, policy, authorization }) => {
			const reason = parentBoundReason(session, request, policy, tree);
			if (reason !== undefined || !tree) {
				logger.debug("Managed routing: child stays on this Mac", { call: authorization.call, reason });
				return undefined;
			}
			const requestKey = crypto.randomUUID();
			let reply: RpcHostExecPlacedReply;
			try {
				reply = await client.place(
					{
						requestKey,
						root: authorization.root,
						call: authorization.call,
						item: authorization.item,
						attempt: authorization.attempt,
						agent: authorization.agent,
						harness: authorization.harness ?? "omp",
						route: authorization.route,
						...(authorization.level ? { level: authorization.level } : {}),
						cwd: session.cwd,
						base: tree.base,
						subdir: tree.subdir,
						readOnly: isReader(policy, request),
						images: (request.images?.length ?? 0) > 0,
					},
					signal,
				);
			} catch (error) {
				root.hostExec?.cancel(requestKey, requestKey);
				throw new ManagedRoutingError(
					`Borg could not place this subagent: ${error instanceof Error ? error.message : String(error)} Nothing was started.`,
				);
			}
			if (reply.placement === "local") return undefined;
			if (reply.placement === "remote" && reply.host && reply.repository) {
				const { base, subdir, repoRoots } = tree;
				return { requestKey, host: reply.host, repository: reply.repository, base, subdir, repoRoots };
			}
			throw new ManagedRoutingError(
				`Borg refused to place this subagent: ${reply.placement === "refused" ? reply.error : "the answer was invalid"}. Nothing was started.`,
			);
		}),
	);
	const failed = outcomes.find(outcome => outcome.status === "rejected");
	if (failed) {
		for (const outcome of outcomes) {
			if (outcome.status === "fulfilled" && outcome.value)
				root.hostExec?.cancel(outcome.value.requestKey, outcome.value.requestKey);
		}
		throw failed.reason;
	}
	return outcomes.map(outcome => (outcome.status === "fulfilled" ? outcome.value : undefined));
}

/** Target end: the grant's exact route on this Mac's own live offers, with no reservation of its own. */
export function authorizeGrantedChild(grant: RemoteChildGrant, context: DispatchContext): ManagedRouteAuthorization[] {
	const [item] = context.items;
	const offer = item?.offers.find(
		candidate =>
			candidate.harness === grant.harness &&
			candidate.route === grant.route &&
			(grant.level === undefined ? candidate.levels.length === 0 : candidate.levels.includes(grant.level)) &&
			isHostTaskOffer(candidate),
	);
	if (!item || context.items.length !== 1 || !offer) {
		throw new ManagedRoutingError(
			`This Mac has no live offer for ${grant.route}${grant.level ? ` at ${grant.level}` : ""}.`,
			{ category: "no-eligible-route" },
		);
	}
	const hold = `remote:${grant.requestKey}`;
	const answer = {
		protocol: 2,
		decisions: [
			{
				item: item.item,
				offer: offer.offer,
				harness: offer.harness,
				route: offer.route,
				pool: offer.pool,
				...(grant.level === undefined ? {} : { level: grant.level }),
				hold,
			},
		],
	};
	// The parent's Mac owns the one reservation, so nothing is settled here.
	return authorizationsFromAnswer(answer, context).map(authorization => ({ ...authorization, holds: [] }));
}

/**
 * Bind the images an assignment names (`$$IMG2$$`) to the request, renumbered in the order the child
 * receives them. Without this a child, local or remote, gets a reference it cannot resolve.
 */
export function withReferencedImages(request: StructuredSubagentRequest): StructuredSubagentRequest {
	if (request.images || !requestTexts(request).some(value => value.includes("$$IMG"))) return request;
	const messages = request.session.getAgentSession?.()?.messages;
	if (!messages) return request;
	const resolver = buildWireReferenceResolver(messages);
	const images: ImageContent[] = [];
	const renumbered = new Map<number, number>();
	const rewrite = (value: string): string => {
		let out = "";
		let from = 0;
		for (const reference of scanWireReferences(value)) {
			if (reference.kind !== "IMG") continue;
			let position = renumbered.get(reference.n);
			if (position === undefined) {
				const image = resolver.resolve("IMG", reference.n)?.image;
				if (!image || isBlobRef(image.data)) continue;
				if (images.length === REMOTE_CHILD_LIMITS.attachments)
					throw new Error(
						`A subagent takes at most ${REMOTE_CHILD_LIMITS.attachments} images. Split the assignment.`,
					);
				images.push(image);
				position = images.length;
				renumbered.set(reference.n, position);
			}
			out += value.slice(from, reference.index) + formatWireReference("IMG", position);
			from = reference.index + reference.token.length;
		}
		return out + value.slice(from);
	};
	const next: StructuredSubagentRequest = {
		...request,
		assignment: rewrite(request.assignment),
		...(request.context === undefined ? {} : { context: rewrite(request.context) }),
		...(request.steps === undefined ? {} : { steps: request.steps.map(rewrite) }),
	};
	return images.length > 0 ? { ...next, images } : request;
}

/** One remote turn: the executor options a local run would have had, and where its files go. */
export interface RemoteChildTurn {
	root: ManagedRoot;
	authorization: ManagedRouteAuthorization;
	options: ExecutorOptions;
	request: StructuredSubagentRequest;
	policy: EffectiveSubagentPolicy;
	/** A revival's message; the first turn sends the request itself. */
	message?: string;
}

function buildPayload(turn: RemoteChildTurn): RemoteChildPayload {
	const { options, request, policy, message } = turn;
	const { agent } = options;
	const mcp = intersectMCPServers(options.mcpServers, agent.mcp);
	const first = message === undefined;
	const { schema } = policy;
	return {
		agent: {
			name: agent.name,
			description: agent.description,
			systemPrompt: agent.systemPrompt,
			source: agent.source,
			...(mcp ? { mcp: [...mcp] } : {}),
			...(agent.skills ? { skills: agent.skills } : {}),
			...(agent.autoloadSkills ? { autoloadSkills: agent.autoloadSkills } : {}),
			...(agent.readSummarize !== undefined ? { readSummarize: agent.readSummarize } : {}),
			...(agent.memory !== undefined ? { memory: agent.memory } : {}),
		},
		assignment: message ?? request.assignment,
		sourceRoots: turn.authorization.remote!.repoRoots,
		...(first && request.context?.trim() ? { context: request.context } : {}),
		...(first && request.steps?.length ? { steps: request.steps } : {}),
		...(request.solutionSpace?.trim() ? { solutionSpace: request.solutionSpace } : {}),
		...(first && options.planReference
			? { plan: { path: options.planReference.path, content: options.planReference.content } }
			: {}),
		...(schema.source === "none" ? {} : { outputSchema: { schema: schema.schema, mode: schema.mode } }),
		enableLsp: policy.enableLsp,
	};
}

/** The exact grant of this turn, checked with the same parser the target uses. */
function issueGrant(turn: RemoteChildTurn): {
	grant: string;
	digest: string;
	payload: string;
	attachments: { mimeType: string; data: string }[];
} {
	const { authorization, options, request, policy } = turn;
	const remote = authorization.remote!;
	const payload = JSON.stringify(buildPayload(turn));
	const images = turn.message === undefined ? (request.images ?? []) : [];
	const attachments = images.map(({ mimeType, data }) => ({ mimeType, data }));
	const manifest = images.map(({ mimeType, data }): RemoteChildAttachment => {
		const bytes = Buffer.from(data, "base64");
		return { mime: mimeType, bytes: bytes.byteLength, sha256: remoteChildDigest(bytes) };
	});
	const { maxRuntimeMs } = options;
	const grant = {
		v: 1,
		requestKey: remote.requestKey,
		generation: (remote.grant?.generation ?? 0) + 1,
		root: authorization.root,
		call: authorization.call,
		item: authorization.item,
		attempt: authorization.attempt,
		childId: options.id,
		agent: authorization.agent,
		host: remote.host,
		repository: remote.repository,
		base: remote.base,
		subdir: remote.subdir,
		harness: authorization.harness ?? "omp",
		route: authorization.route,
		...(authorization.level ? { level: authorization.level } : {}),
		tools: options.agent.tools ?? null,
		readOnly: isReader(policy, request),
		writePolicy: options.writePolicy === "read-only-strict" ? "read-only-strict" : "read-write",
		expiresAt: Date.now() + REMOTE_CHILD_LIMITS.admissionMs,
		payload: remoteChildDigest(payload),
		attachments: manifest,
		...(maxRuntimeMs !== undefined && maxRuntimeMs >= 0 ? { maxRuntimeMs } : {}),
	} satisfies RemoteChildGrant;
	const bytes = JSON.stringify(grant);
	const digest = remoteChildDigest(bytes);
	const parsed = parseRemoteChildGrant(bytes, digest);
	if (!parsed || !parseRemoteChildPayload(payload, parsed) || !parseRemoteChildImages(attachments, parsed))
		throw new ManagedRoutingError("This subagent's role, assignment or images cannot be sent to another Mac.");
	return { grant: bytes, digest, payload, attachments };
}

const lost = (error: string): RemoteChildOutcome => ({ status: "unconfirmed", spendPossible: true, error });

/** "Completed" without spend or a session contradicts itself, so it proves no end either. */
const provesEnd = (outcome: RemoteChildOutcome): boolean =>
	outcome.status !== "unconfirmed" &&
	(outcome.status !== "completed" || (outcome.spendPossible && outcome.sessionId !== undefined));

/**
 * Send the grant and wait for the end the target proves. A lost or reconnected host is asked once to
 * read the same grant back; only then is the end unconfirmed. Call it with an unaborted signal: the
 * grant leaves before this first waits.
 */
async function awaitOutcome(
	turn: RemoteChildTurn,
	client: RemoteChildClient,
	params: { grant: string; digest: string; payload: string; attachments: { mimeType: string; data: string }[] },
	onEvent: Parameters<RemoteChildClient["child"]>[1],
): Promise<RemoteChildOutcome> {
	const { root, authorization, options } = turn;
	const { requestKey, host } = authorization.remote!;
	const { signal } = options;
	const gaveUp = Promise.withResolvers<RemoteChildOutcome>();
	let driving: Promise<RemoteChildOutcome>;
	let timer: NodeJS.Timeout | undefined;
	const onAbort = () => {
		root.hostExec?.cancel(requestKey, requestKey);
		timer ??= setTimeout(() => {
			// The grant is still out: its end may yet arrive on this connection (`retireLateRemote`).
			if (authorization.journalAttempt) root.lateRemoteEnds.set(authorization.journalAttempt, driving);
			gaveUp.resolve(lost(`Stop was sent to ${host}, which has not confirmed that this subagent ended.`));
		}, REMOTE_CANCEL_GRACE_MS);
	};
	const drive = async (): Promise<RemoteChildOutcome> => {
		const outcome = await client
			.child({ requestKey, ...params }, onEvent)
			.catch(error => lost(error instanceof Error ? error.message : String(error)));
		if (outcome.status !== "unconfirmed") return outcome;
		const current = root.hostExec?.remote;
		if (!current) return outcome;
		// The new connection never saw this caller's stop.
		if (signal?.aborted) root.hostExec?.cancel(requestKey, requestKey);
		return current.reconcile(requestKey, params.digest).catch(() => outcome);
	};
	try {
		signal?.addEventListener("abort", onAbort, { once: true });
		driving = drive();
		return await Promise.race([driving, gaveUp.promise]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/** Write what the child returned beside every other subagent artifact of this session. */
async function saveArtifacts(turn: RemoteChildTurn, outcome: RemoteChildOutcome): Promise<Partial<SingleResult>> {
	const { options, authorization, policy } = turn;
	const dir = options.artifactsDir;
	if (!dir) return {};
	const saved: Partial<SingleResult> = {};
	if (outcome.output?.trim()) {
		saved.outputPath = path.join(dir, `${options.id}.md`);
		await Bun.write(saved.outputPath, outcome.output);
	}
	if (policy.isIsolated && outcome.patch !== undefined) {
		const generation = authorization.remote!.grant!.generation;
		const name = generation > 1 ? `${options.id}-${generation}` : options.id;
		saved.patchPath = path.join(dir, `${name}.patch`);
		await Bun.write(saved.patchPath, outcome.patch);
		saved.hasRootChanges = outcome.patch.trim().length > 0;
		saved.nestedPatches = outcome.nestedPatches ?? [];
		saved.nestedPatchPaths = await persistNestedPatches(dir, name, saved.nestedPatches);
	}
	return saved;
}

/**
 * Run one placed child, or one more turn of it, on its Mac.
 *
 * The one gate before any effect: the result has exit status 0 only when its call still wants it and the
 * evidence verifies. Merging, revival and presentation all follow that status.
 */
export async function runRemoteChild(turn: RemoteChildTurn): Promise<SingleResult> {
	const { root, authorization, options, policy } = turn;
	const startedAt = Date.now();
	const remote = authorization.remote!;
	const { requestKey, host } = remote;
	/** The host, while this turn may still be sent. */
	const sendable = () => (options.signal?.aborted ? undefined : root.hostExec?.remote);
	/** Nothing left this Mac: an ordinary end before spend. The caller gives the placement back. */
	const unsent = () =>
		options.signal?.aborted
			? baseFailure(options, startedAt, "Cancelled before start", true)
			: baseFailure(options, startedAt, `The connection to ${host} closed before this subagent started.`);
	if (!sendable()) return unsent();
	const params = issueGrant(turn);
	const attempt = authorization.journalAttempt;
	if (attempt) await root.journal.sendRemote(attempt, { requestKey, digest: params.digest, host });
	// A stop or a lost host during that write must not send. Nothing below waits before the grant is out.
	const client = sendable();
	if (!client) return unsent();
	remote.grant = { digest: params.digest, generation: (remote.grant?.generation ?? 0) + 1 };
	remote.pool = undefined;

	const admit = (admission: RemoteChildAdmission) => {
		if (admission.route === authorization.route && admission.level === authorization.level)
			remote.pool = admission.pool;
	};
	/** False once the phase ended or replaced this attempt: its late result belongs to nothing. */
	const isCurrent = () => !attempt || root.journal.attempt(attempt)?.state === "active";
	let assigned: Promise<void> | undefined;
	const assign = (sessionId: string) => {
		remote.sessionId ??= sessionId;
		// A revival is not a new journaled child.
		if (attempt && turn.message === undefined && isCurrent())
			assigned ??= root.journal.assignChild(attempt, options.id, sessionId, undefined);
	};
	let dispatched = false;
	const dispatch = () => {
		if (dispatched) return;
		dispatched = true;
		options.onFirstChatDispatch?.();
	};
	const outcome = await awaitOutcome(turn, client, params, frame => {
		if (frame.state === "child_admitted") admit(frame.admission);
		else {
			assign(frame.sessionId);
			assigned?.catch(() => undefined);
			dispatch();
		}
	});
	if (outcome.admission) admit(outcome.admission);
	const unconfirmed = !provesEnd(outcome);
	if (outcome.spendPossible || unconfirmed) dispatch();
	const { sessionId } = outcome;
	if (sessionId) {
		assign(sessionId);
		await assigned;
	}
	const saved = await saveArtifacts(turn, outcome);
	// Read last: a stop during any wait above still keeps the result out of the parent's tree.
	const aborted = !unconfirmed && (outcome.status === "cancelled" || options.signal?.aborted === true || !isCurrent());
	const completed = outcome.status === "completed" && !unconfirmed && !aborted;
	const error = completed
		? outcome.error
		: unconfirmed
			? `${outcome.error ?? `${host} did not confirm how this subagent ended.`} It may still be running there, so Borg will not start it again; its work stays on ${host}.`
			: (outcome.error ?? `The subagent on ${host} was ${aborted ? "cancelled" : outcome.status}.`);
	const { usage, served } = outcome;
	const result: SingleResult = {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		assignment: options.assignment,
		description: options.description,
		exitCode: completed && error === undefined ? 0 : 1,
		output: outcome.output ?? "",
		stderr: error ?? "",
		truncated: outcome.truncated === true,
		durationMs: Date.now() - startedAt,
		tokens: outcome.tokens ?? 0,
		requests: outcome.requests ?? (outcome.spendPossible ? 1 : 0),
		modelOverride: options.modelOverride,
		modelRole: options.modelRole,
		resolvedModel: authorizedSelector(authorization),
		resolvedModelIdentity: authorization.route,
		...(usage
			? {
					usage: {
						...usage,
						totalTokens: usage.input + usage.output,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				}
			: {}),
		...(error !== undefined ? { error } : {}),
		...(aborted ? { aborted: true, abortReason: error ?? "Cancelled" } : {}),
		...(unconfirmed ? { unconfirmed: true as const } : {}),
		...(sessionId || outcome.configuredRoute
			? {
					managedEvidence: {
						sessionId: sessionId ?? "",
						served: served ?? null,
						...(outcome.configuredRoute ? { configuredRoute: outcome.configuredRoute } : {}),
					},
				}
			: {}),
		...(outcome.structuredOutput
			? { structuredOutput: { ...outcome.structuredOutput, source: policy.schema.source } }
			: {}),
		...(policy.isIsolated ? { isolated: true } : {}),
		...saved,
	};
	if (result.exitCode === 0) {
		const reason =
			sessionId === remote.sessionId
				? judgeServing(authorization, result).reason
				: "it reported the end of a different session than the one it started";
		if (reason !== undefined) {
			result.unverified = true;
			result.exitCode = 1;
			result.error = result.stderr = `The subagent on ${host} finished, but ${reason}. Nothing it did was applied.`;
		}
	}
	return result;
}

/** End exactly the `unknown` attempt that sent this grant. Its result came too late to be used. */
async function retire(
	root: ManagedRoot,
	id: string,
	{ digest, host }: AttemptRemote,
	outcome: RemoteChildOutcome,
): Promise<void> {
	root.journal.recoverRemote(
		id,
		digest,
		`it ${outcome.status} on ${host} after its parent call ended; its result was not used`,
	);
	await root.journal.durable();
}

/**
 * Wait for the end of a grant whose cancel grace ran out while its reply was still pending on this
 * connection, then free its attempt. The caller already settled the reservation as spent, so this
 * charges nothing. Without such a grant, or if the connection drops first, the attempt waits for
 * {@link reconcileRemoteChildren}.
 */
export async function retireLateRemote(root: ManagedRoot, id: string): Promise<void> {
	const lateEnd = root.lateRemoteEnds.get(id);
	root.lateRemoteEnds.delete(id);
	const sent = root.journal.attempt(id)?.remote;
	if (!sent || !lateEnd) return;
	try {
		const outcome = await lateEnd;
		if (provesEnd(outcome)) await retire(root, id, sent, outcome);
	} catch (error) {
		logger.warn("Managed routing: a late remote end was not recorded", {
			host: sent.host,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Ask the host about every child whose end this root lost (a restart, a dropped connection). A proved
 * end releases the attempt; anything less leaves it claimed. `settle` is the policy settlement of
 * `./dispatch`, passed in so this file does not import it.
 */
export async function reconcileRemoteChildren(
	root: ManagedRoot,
	settle: (attempt: ManagedAttempt, spendPossible: boolean) => Promise<void>,
): Promise<void> {
	const client = root.hostExec?.remote;
	if (!client) return;
	await Promise.all(
		root.journal.unconfirmedRemotes().map(async attempt => {
			const { requestKey, digest, host } = attempt.remote!;
			try {
				const outcome = await client.reconcile(requestKey, digest);
				if (!provesEnd(outcome)) return;
				await settle(attempt, attempt.spent || outcome.spendPossible);
				await retire(root, attempt.id, attempt.remote!, outcome);
			} catch (error) {
				logger.warn("Managed routing: a remote child is still unconfirmed", {
					host,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}),
	);
}
