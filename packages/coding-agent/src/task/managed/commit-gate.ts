/**
 * The managed phase commit (Plan 079 Phase 4 §3): the gate that refuses a phase commit without
 * verified row coverage, and the single-use consumption that lets at most one commit consume a phase.
 *
 * Gate, in order: no caller-authored `Model-Route:` line, no amend; an earlier interrupted attempt is
 * reconciled against Git before anything else; the policy re-binds the phase (worktree, plan, phase
 * and assignment digest must still match); every row has a `verified` settlement at its current
 * generation and no attempt is running. The engine then writes one `Model-Route` trailer per
 * distinct served route and effort. Consumption: a single-use intent (selection, base HEAD, trailers)
 * is journaled before Git is touched; afterwards the SHA is recorded and the phase cleared. After an
 * error or a restart the actual HEAD is reconciled against the intent: only a HEAD that still equals
 * the base proves nothing was written; only a commit that matches parent, tree and trailers proves it was.
 * Anything else is ambiguous and blocks the phase. Never a Git hook, never a check on unrelated commits.
 */
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { CommitOutcome, CommitRequest } from "../../commit/selective/apply";
import type { Draft } from "../../commit/selective/draft";
import { phaseBindingFromAnswer } from "./begin-plan-phase";
import { routeTrailer } from "./evidence";
import type { ConsumptionIntent, IntentPath } from "./journal";
import { ManagedRoutingError, runPolicyOperation } from "./policy";
import type { ManagedRoot } from "./roots";
import type { ManagedPhaseBinding } from "./types";

/** Most commits above the base that reconciliation will inspect for the one it wrote. */
const MAX_RECONCILE_COMMITS = 64;

const sha256 = (bytes: Uint8Array | string): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** A caller-authored route trailer in any part of the message, in any case or spacing. */
const ROUTE_TRAILER_LINE = /^[ \t]*model-route[ \t]*:/im;

/** Throw when the caller wrote a `Model-Route:` line: the engine writes them from verified evidence only. */
export function assertNoRouteTrailer(request: CommitRequest): void {
	const fixes = request.fixes === undefined ? [] : Array.isArray(request.fixes) ? request.fixes : [request.fixes];
	const body = typeof request.body === "string" ? request.body : (request.body ?? []).join("\n");
	if (ROUTE_TRAILER_LINE.test([request.subject, body, ...fixes.map(String)].join("\n"))) {
		throw new ManagedRoutingError(
			"A phase commit must not carry a `Model-Route:` line: the engine writes one per distinct served route and effort from verified serving evidence.",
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

/** Whether commit `sha` is the one `intent` describes: single parent chain, subject, trailers and every selected path. */
async function commitMatches(repo: VcsGitRepo, intent: ConsumptionIntent, sha: string): Promise<boolean> {
	const details = await repo.commitDetails(sha);
	if (details.parents.length > 1) return false;
	const lines = details.message.split("\n");
	if (lines[0] !== intent.subject) return false;
	const trailers = lines.filter(line => ROUTE_TRAILER_LINE.test(line)).map(line => line.trim());
	if (trailers.length !== intent.trailers.length || !intent.trailers.every(line => trailers.includes(line)))
		return false;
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
				? "HEAD moved, and no commit above the base matches the intended parent, tree and trailers"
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
	const request = args.request;
	const journal = root.journal;
	assertNoRouteTrailer(request);
	if (request.amend)
		throw new ManagedRoutingError("A phase commit cannot amend: it must add the commit that consumes the phase.");
	const argv = root.argv();
	const repo = vcs.requireGit(draft.root);

	// An earlier attempt that never reported its end is reconciled with Git before anything else.
	const consumedMessage = (sha: string) =>
		`This phase was already consumed by commit ${sha.slice(0, 10)}; its rows cannot be used again.`;
	const interrupted = journal.pendingIntent(binding);
	if (interrupted) {
		const resolved = await reconcileIntent(repo, interrupted);
		if (resolved.kind === "ambiguous") {
			throw blocked(
				"A previous commit of this phase was interrupted and cannot be proven written or not",
				`${resolved.reason}.`,
			);
		}
		if (resolved.kind === "committed") {
			journal.closeIntent(interrupted.id, { outcome: "committed", sha: resolved.sha });
			root.bindings.delete(binding.cwd);
			throw new ManagedRoutingError(consumedMessage(resolved.sha));
		}
		journal.closeIntent(interrupted.id, { outcome: "no-write" });
	}
	const consumed = journal.consumedBy(binding);
	if (consumed) throw new ManagedRoutingError(consumedMessage(consumed));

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

	// From here to the intent everything is synchronous, so of two racing commits at most one opens it.
	const coverage = journal.coverage(binding);
	if (!coverage.ok) {
		throw new ManagedRoutingError(
			`Phase ${binding.phase} of ${binding.path} cannot be committed: ${coverage.reason}.`,
		);
	}
	const trailers = [...new Set(coverage.served.map(routeTrailer))];
	const intent = journal.openIntent(binding, {
		fingerprint: sha256(JSON.stringify([draft.head, selection])),
		baseHead: draft.head,
		subject: request.subject.trim(),
		trailers,
		paths: selection,
	});
	if (typeof intent === "string")
		throw new ManagedRoutingError(`Phase ${binding.phase} of ${binding.path} cannot be committed: ${intent}.`);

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
			journal.closeIntent(intent.id, { outcome: "no-write" });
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
	journal.closeIntent(intent.id, { outcome: "committed", sha: outcome.sha });
	root.bindings.delete(binding.cwd);
	return outcome;
}
