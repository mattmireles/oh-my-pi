/**
 * The managed phase commit (Plan 079 Phase 4 §3): the gate that refuses a phase commit without
 * verified row coverage, and the single-use consumption that lets at most one commit consume a phase.
 *
 * One exclusive lock on the worktree's git dir is held from the first reconciliation through the Git
 * write and the close of the intent, so no other call, root or process on the worktree can close a
 * live intent or open a second one. Under it the worktree ledger (`./worktree-ledger.ts`) records the
 * intent in flight and the consuming commit for every root, so a second root that never saw the first
 * one's journal still cannot consume the same phase. Under it, in order: no caller-authored
 * `Model-Route:`/`Legacy-Route:` line, no amend; an earlier interrupted attempt is reconciled against
 * Git; the policy re-binds the phase (worktree, plan, phase, assignment digest and generation must
 * still match); every row has a `verified` settlement at its current generation, or an explicit
 * legacy reconciliation for a pre-`borg.37` row with no native attempt, and no attempt is running.
 * The engine then writes one `Model-Route` trailer per distinct verified route and effort and one
 * `Legacy-Route` trailer per distinct reconciled legacy route and effort. Consumption: a single-use intent
 * (selection, base HEAD, trailers) is journaled and confirmed on disk before Git is touched; afterwards
 * the SHA is recorded (and confirmed) and the phase cleared. After an error or a restart the actual
 * HEAD is reconciled against the intent: only a HEAD that still equals the base proves nothing was
 * written; only a commit directly on the base whose changed paths are exactly the intended ones, with
 * the intended content and trailers, proves it was. Anything else is ambiguous and blocks the phase.
 * Never a Git hook, never a check on unrelated commits.
 *
 * Known limitation (fails closed): the intent records content digests of the selected text, so a
 * checkout whose Git form differs from the working-tree text (`core.autocrlf`, `eol` attributes, clean
 * filters) never matches after an interruption; reconciliation then reports ambiguity and the owner
 * inspects HEAD instead of the engine guessing.
 */
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { writePolicyRefusal } from "../write-policy";
import type { CommitOutcome, CommitRequest } from "../../commit/selective/apply";
import type { Draft } from "../../commit/selective/draft";
import { legacyCoverageFromAnswer, phaseBindingFromAnswer } from "./begin-plan-phase";
import { legacyRouteTrailer, routeTrailer } from "./evidence";
import type { ConsumptionIntent, IntentPath } from "./journal";
import { ManagedRoutingError, runPolicyOperation } from "./policy";
import type { ManagedRoot } from "./roots";
import { ledgerKey, readLedger, writeLedger } from "./worktree-ledger";
import { acquireWorktreeCommitLock } from "./worktree-lock";
import type { ManagedPhaseBinding } from "./types";

/** Most commits above the base that reconciliation will inspect for the one it wrote. */
const MAX_RECONCILE_COMMITS = 64;

const sha256 = (bytes: Uint8Array | string): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** A caller-authored route trailer in any part of the message, in any case or spacing. */
const ROUTE_TRAILER_LINE = /^[ \t]*(?:model-route|legacy-route)[ \t]*:/im;

/** Throw when the caller wrote a route trailer: the engine writes them from its own evidence only. */
export function assertNoRouteTrailer(request: CommitRequest): void {
	const fixes = request.fixes === undefined ? [] : Array.isArray(request.fixes) ? request.fixes : [request.fixes];
	const body = typeof request.body === "string" ? request.body : (request.body ?? []).join("\n");
	const combined = [request.subject, body, ...fixes.map(String)].join("\n").replace(/\r\n?/g, "\n");
	if (ROUTE_TRAILER_LINE.test(combined)) {
		throw new ManagedRoutingError(
			"A phase commit must not carry a `Model-Route:` or `Legacy-Route:` line: the engine writes them from verified serving evidence and explicit legacy reconciliation.",
		);
	}
}

/** Whether `a` and `b` are checkouts of the same repository worktree. */
export function sameWorktree(a: string, b: string): boolean {
	const left = vcs.git(a)?.info().repoRoot;
	const right = vcs.git(b)?.info().repoRoot;
	return left !== undefined && left === right;
}

/** The selection's final state per path, by digest, read before Git is touched. */
async function selectionPaths(repo: VcsGitRepo, draft: Draft): Promise<IntentPath[]> {
	const paths: IntentPath[] = [];
	for (const change of draft.selection()) {
		if (change.after === null) {
			paths.push({ path: change.path, mode: null, digest: null });
		} else if (change.kind === "text") {
			const { mode, text } = change.after;
			paths.push({ path: change.path, mode, digest: mode === "160000" ? null : sha256(text) });
		} else {
			const blob = await repo.showBlob(change.after.id);
			paths.push({ path: change.path, mode: change.after.mode, digest: blob.truncated ? null : sha256(blob.data) });
		}
	}
	return paths;
}

type Reconciled = { kind: "no-write" } | { kind: "committed"; sha: string } | { kind: "ambiguous"; reason: string };

/**
 * Whether commit `sha` is the one `intent` describes: directly on the intended base, changing exactly the
 * intended paths, with the intended subject, trailers and content. A matching selected path alone is not
 * proof: an extra changed path, another parent or a different base disqualifies it.
 */
async function commitMatches(repo: VcsGitRepo, intent: ConsumptionIntent, sha: string): Promise<boolean> {
	const details = await repo.commitDetails(sha);
	if (
		intent.baseHead === null
			? details.parents.length !== 0
			: details.parents.length !== 1 || details.parents[0] !== intent.baseHead
	) {
		return false;
	}
	const lines = details.message.split("\n");
	if (lines[0] !== intent.subject) return false;
	const trailers = lines.filter(line => ROUTE_TRAILER_LINE.test(line)).map(line => line.trim());
	if (trailers.length !== intent.trailers.length || !intent.trailers.every(line => trailers.includes(line)))
		return false;
	const changed =
		intent.baseHead === null
			? (await repo.lsTree(sha, [])).map(entry => entry.path)
			: await repo.changedFiles({ base: intent.baseHead, head: sha });
	const intended = new Set(intent.paths.map(entry => entry.path));
	if (changed.length !== intended.size || changed.some(file => !intended.has(file))) return false;
	for (const entry of intent.paths) {
		if (entry.mode === null) {
			if (await repo.treeEntryInfo(sha, entry.path)) return false;
			continue;
		}
		const [listed] = await repo.lsTree(sha, [entry.path]);
		if (!listed || listed.mode !== entry.mode) return false;
		if (entry.digest === null) continue;
		const blob = await repo.readTreeBlob(sha, entry.path);
		if (blob.truncated || sha256(blob.data) !== entry.digest) return false;
	}
	return true;
}

/** Decide, from Git alone, whether the commit `intent` announced was written. */
export async function reconcileIntent(repo: VcsGitRepo, intent: ConsumptionIntent): Promise<Reconciled> {
	const head = (await repo.headSha()) ?? null;
	if (head === intent.baseHead) return { kind: "no-write" };
	if (head === null)
		return { kind: "ambiguous", reason: "HEAD is unborn although the commit started from an existing HEAD" };
	const candidates = intent.baseHead === null ? [head] : await repo.revListRange(intent.baseHead, head);
	if (candidates.length > MAX_RECONCILE_COMMITS) {
		return { kind: "ambiguous", reason: `HEAD is ${candidates.length} commits past the commit's base` };
	}
	const matching: string[] = [];
	for (const sha of candidates) if (await commitMatches(repo, intent, sha)) matching.push(sha);
	if (matching.length === 1) return { kind: "committed", sha: matching[0]! };
	return {
		kind: "ambiguous",
		reason:
			matching.length === 0
				? "HEAD moved, and no commit directly on the base matches the intended paths, content and trailers"
				: "several commits match the intended tree and trailers",
	};
}

const blocked = (what: string, detail: string) =>
	new ManagedRoutingError(
		`${what}: ${detail} The phase's rows cannot be reused until the owner inspects HEAD and ends the phase with end_plan_phase.`,
	);

/** The outcome of a commit that Git wrote but whose own return was lost. */
async function outcomeOf(repo: VcsGitRepo, sha: string): Promise<CommitOutcome> {
	const details = await repo.commitDetails(sha);
	const parent = details.parents[0] ?? null;
	return {
		sha,
		subject: details.message.split("\n", 1)[0]!,
		paths:
			parent === null
				? (await repo.lsTree(sha, [])).map(entry => entry.path)
				: await repo.changedFiles({ base: parent, head: sha }),
		parent,
		indexNotes: [],
	};
}

/** Commit the draft's selection as the consumption of `binding`'s phase, through `commit`. */
export async function commitManagedPhase(args: {
	root: ManagedRoot;
	binding: ManagedPhaseBinding;
	draft: Draft;
	request: CommitRequest;
	signal?: AbortSignal;
	/** The actual Git commit (`commitSelection`); injected so the gate owns everything around it. */
	commit: (request: CommitRequest) => Promise<CommitOutcome>;
}): Promise<CommitOutcome> {
	const { root, binding, draft, signal, commit } = args;
	if (root.writePolicy === "read-only-strict") {
		throw new ManagedRoutingError(writePolicyRefusal(root.writePolicy, "commit"));
	}
	const request = args.request;
	assertNoRouteTrailer(request);
	if (request.amend)
		throw new ManagedRoutingError("A phase commit cannot amend: it must add the commit that consumes the phase.");
	const restoring = root.restoreProblem(binding.cwd);
	if (restoring) throw new ManagedRoutingError(restoring);
	const repo = vcs.requireGit(draft.root);
	// Everything from the first reconciliation to the closed intent runs under the worktree's lock.
	const gitDir = repo.info().gitDir;
	const release = root.holdLease(await acquireWorktreeCommitLock(gitDir, signal));
	try {
		return await consumePhase({ root, binding, draft, request, signal, commit, repo, gitDir });
	} finally {
		release();
	}
}

async function consumePhase(args: {
	root: ManagedRoot;
	binding: ManagedPhaseBinding;
	draft: Draft;
	request: CommitRequest;
	signal?: AbortSignal;
	commit: (request: CommitRequest) => Promise<CommitOutcome>;
	repo: VcsGitRepo;
	/** The worktree's git dir: home of the commit lock and the consumption ledger. */
	gitDir: string;
}): Promise<CommitOutcome> {
	const { root, binding, draft, signal, commit, repo, gitDir } = args;
	const request = args.request;
	const journal = root.journal;
	const argv = root.argv();

	// The lock wait may have outlived the phase: another caller consumed it, or it was ended meanwhile.
	const consumedMessage = (sha: string) =>
		`This phase was already consumed by commit ${sha.slice(0, 10)}; its rows cannot be used again.`;
	const alreadyConsumed = journal.consumedBy(binding);
	if (alreadyConsumed) throw new ManagedRoutingError(consumedMessage(alreadyConsumed));
	// The worktree ledger is what every root and process reads: another root may have consumed the phase,
	// or left a commit in flight whose outcome only Git can tell.
	const key = ledgerKey(binding);
	const ledger = readLedger(gitDir);
	const consumedElsewhere = ledger.consumed[key];
	if (consumedElsewhere) throw new ManagedRoutingError(consumedMessage(consumedElsewhere));
	const inFlight = ledger.pending[key];
	if (inFlight && inFlight.id !== journal.pendingIntent(binding)?.id) {
		const resolved = await reconcileIntent(repo, inFlight);
		if (resolved.kind === "ambiguous") {
			throw blocked(
				"Another session's commit of this phase was interrupted and cannot be proven written or not",
				`${resolved.reason}.`,
			);
		}
		delete ledger.pending[key];
		if (resolved.kind === "committed") ledger.consumed[key] = resolved.sha;
		writeLedger(gitDir, ledger);
		if (resolved.kind === "committed") throw new ManagedRoutingError(consumedMessage(resolved.sha));
	}
	const current = root.bindings.get(binding.cwd);
	if (
		!current ||
		current.digest !== binding.digest ||
		current.phase !== binding.phase ||
		current.path !== binding.path ||
		current.generation !== binding.generation
	) {
		throw new ManagedRoutingError(
			`Phase ${binding.phase} of ${binding.path} is no longer bound in this worktree; call begin_plan_phase again.`,
		);
	}

	// An earlier attempt that never reported its end is reconciled with Git before anything else.
	const interrupted = journal.pendingIntent(binding);
	if (interrupted) {
		const resolved = await reconcileIntent(repo, interrupted);
		if (resolved.kind === "ambiguous") {
			throw blocked(
				"A previous commit of this phase was interrupted and cannot be proven written or not",
				`${resolved.reason}.`,
			);
		}
		delete ledger.pending[key];
		if (resolved.kind === "committed") {
			ledger.consumed[key] = resolved.sha;
			writeLedger(gitDir, ledger);
			await closeCommitted(root, binding, interrupted.id, resolved.sha);
			throw new ManagedRoutingError(consumedMessage(resolved.sha));
		}
		writeLedger(gitDir, ledger);
		await journal.closeIntent(interrupted.id, { outcome: "no-write" });
	}

	// The phase must still be what was bound: the policy re-binds it from the worktree's plan file.
	const selection = await selectionPaths(repo, draft);
	const answer = await runPolicyOperation(
		argv,
		{ op: "phase", cwd: binding.cwd, plan: binding.path, phase: binding.phase },
		signal,
	);
	const fresh = phaseBindingFromAnswer(answer, binding.cwd);
	if (fresh.digest !== binding.digest || fresh.path !== binding.path || fresh.phase !== binding.phase) {
		throw new ManagedRoutingError(
			`The assignment digest of phase ${binding.phase} of ${binding.path} changed since it was bound (stale digest). End the phase with end_plan_phase and begin it again.`,
		);
	}
	if (fresh.generation !== binding.generation) {
		throw new ManagedRoutingError(
			`Phase ${binding.phase} of ${binding.path} was rebound to generation ${fresh.generation} since this root bound generation ${binding.generation}. Call begin_plan_phase again.`,
		);
	}

	const legacy = legacyCoverageFromAnswer(answer);
	const coverage = journal.coverage(binding, legacy);
	if (!coverage.ok) {
		throw new ManagedRoutingError(
			`Phase ${binding.phase} of ${binding.path} cannot be committed: ${coverage.reason}.`,
		);
	}
	const trailers = [
		...new Set([
			...coverage.served.map(routeTrailer),
			...(coverage.legacy ?? []).map(legacyRouteTrailer),
		]),
	];
	// The intent names the HEAD the commit is built on, read under the lock; reconciliation needs the commit's parent to equal it.
	const baseHead = (await repo.headSha()) ?? null;
	const intent = await journal.openIntent(binding, {
		fingerprint: sha256(JSON.stringify([baseHead, selection])),
		baseHead,
		subject: request.subject.trim(),
		trailers,
		paths: selection,
	});
	if (typeof intent === "string")
		throw new ManagedRoutingError(`Phase ${binding.phase} of ${binding.path} cannot be committed: ${intent}.`);
	// Durable in the worktree before Git is touched, like the journal intent.
	ledger.pending[key] = intent;
	writeLedger(gitDir, ledger);

	let outcome: CommitOutcome;
	try {
		outcome = await commit({ ...request, trailers });
	} catch (error) {
		const resolved = await reconcileIntent(repo, intent).catch((reconcileError): Reconciled => ({
			kind: "ambiguous",
			reason: `HEAD could not be read (${String(reconcileError)})`,
		}));
		if (resolved.kind === "no-write") {
			// Only a HEAD still at the base proves nothing was written: the rows stay spendable.
			delete ledger.pending[key];
			writeLedger(gitDir, ledger);
			await journal.closeIntent(intent.id, { outcome: "no-write" });
			throw error;
		}
		if (resolved.kind === "ambiguous") {
			throw blocked(
				`The commit failed (${error instanceof Error ? error.message : String(error)}) and cannot be proven written or not`,
				`${resolved.reason}.`,
			);
		}
		// Git wrote the commit; only its return was lost.
		outcome = await outcomeOf(repo, resolved.sha);
	}
	delete ledger.pending[key];
	ledger.consumed[key] = outcome.sha;
	writeLedger(gitDir, ledger);
	await closeCommitted(root, binding, intent.id, outcome.sha);
	return outcome;
}

/** Record the commit that consumed the phase and unbind it; consumption is acknowledged only once the record is on disk. */
async function closeCommitted(
	root: ManagedRoot,
	binding: ManagedPhaseBinding,
	intent: string,
	sha: string,
): Promise<void> {
	try {
		await root.journal.closeIntent(intent, { outcome: "committed", sha });
	} catch (error) {
		root.unbindPhase(binding.cwd);
		throw new ManagedRoutingError(
			`Commit ${sha.slice(0, 10)} was written to Git but the session journal could not record it (${error instanceof Error ? error.message : String(error)}). The phase is consumed: do not commit its rows again.`,
			{ cause: error },
		);
	}
	root.unbindPhase(binding.cwd);
}
