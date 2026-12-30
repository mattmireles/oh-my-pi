/**
 * Plan 079 managed subagent routing: wire and authorization types shared by the
 * policy client, the batch barrier, the executor and the send gate.
 *
 * A session launched with `--subagent-policy` (or the SDK `subagentPolicy`
 * option) is **managed**: every ordinary child it spawns runs on a route the
 * host policy (`borg model policy`) chose for that exact item, recorded here as
 * an authorization the engine itself generated. Authorizations are plain data
 * so they cross the subagent worker bridge and live in revived session specs.
 */

/** Vision/tool roles. Only legacy protocol 1 leaves their model chain unmanaged. */
export const SPECIALIST_AGENTS: Readonly<Record<string, true>> = {
	"computer-use": true,
	"research-browser": true,
};

/**
 * Model APIs that are another harness's ACP session, which an OMP caller cannot
 * enforce or verify without a native ACP child adapter: never offered.
 */
export const ACP_CHILD_APIS: Readonly<Record<string, true>> = { "antigravity-cli": true };

/** The OAuth login(s) of one provider a managed child may use, as `sessions.restrict` identity keys. */
export interface ManagedCredentials {
	provider: string;
	identityKeys: string[];
}

/** Execution engine serving a managed offer or authorization. */
export type ManagedHarness = "omp" | "antigravity";

/** Canonical Borg `CONFIRMED_UNAVAILABLE` reasons eligible for pre-spend review substitution and cooldown. */
export const CONFIRMED_REVIEW_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
	"review CLI unavailable",
	"review credential unavailable",
	"review effort unavailable",
	"review model unavailable",
	"review quota exhausted",
]);

/**
 * Maps a confirmed OMP provider rejection kind (`"quota-exhausted"` | `"model-unavailable"`) or a
 * canonical host-exec unavailability reason to Borg's `CONFIRMED_UNAVAILABLE` wire string.
 * Returns `undefined` for untyped, ambiguous, or transient reasons (including `"rate-limited"`).
 */
export function canonicalReviewUnavailableReason(reason: string | undefined): string | undefined {
	if (typeof reason !== "string") return undefined;
	if (reason === "quota-exhausted") return "review quota exhausted";
	if (reason === "model-unavailable") return "review model unavailable";
	return CONFIRMED_REVIEW_UNAVAILABLE_REASONS.has(reason) ? reason : undefined;
}

/** How a served turn was verified (`native-stream` for OMP, `runtime-readback` for native Antigravity). */
export type ServingAttestation = "native-stream" | "runtime-readback";

/** Internal host-execution metadata attached after policy selection; never sent to `borg model policy`. */
export interface ManagedHostExecBinding {
	capToken: string;
	requestKey: string;
	readOnly: boolean;
	reviewPaths?: readonly string[];
}

/**
 * One child the host placed on another Mac (`remoteChild: 1`, `./remote-child`). Attached by the engine
 * after the policy decided; the policy never sees it.
 */
export interface ManagedRemoteBinding {
	requestKey: string;
	host: string;
	repository: string;
	/** Commit and directory the child starts from. */
	base: string;
	subdir: string;
	/** Spellings of the parent's repository root its assignment may use; the target maps each to its own. */
	repoRoots: string[];
	/** Last grant sent for this child, once one was. */
	grant?: { digest: string; generation: number };
	/** Native session its first turn started; every later frame and revival must name the same one. */
	sessionId?: string;
	/**
	 * Subscription pool the target proved for this route (`null` = it proved none). Pool tokens are
	 * local to one installation, so the parent's own `pool` can never match what a target served.
	 */
	pool?: string | null;
}

/**
 * The engine's record of one route a policy decision selected. The policy
 * names it only by the opaque `offer` id; every other field is the engine's
 * own offer, so a policy answer can never widen what the child may use.
 */
export interface ManagedRouteAuthorization {
	kind: "route";
	protocol?: 2;
	/** Execution engine serving this route (`omp` when absent in legacy records). */
	harness?: ManagedHarness;
	/**
	 * Explicit policy permission to replace this item's rejected spawn on a confirmed pre-spend refusal,
	 * for an automatic nonterminal non-review decision only. Never set for a review class.
	 */
	retry?: { digest: string; tiers: string[] };
	/**
	 * The same wire metadata for a rowless review slot (`class: "reviews"`). Authorizes typed pre-spend
	 * replacement for review roles only, distinct from non-review {@link retry}.
	 */
	reviewRetry?: { digest: string; tiers: string[] };
	/** Engine-generated opaque offer id the decision referenced. */
	offer: string;
	/** Root session id of the spawn tree. */
	root: string;
	/** Worktree the dispatch ran in. */
	cwd: string;
	/** Parent tool call (or workpool batch) id. */
	call: string;
	/** Item id within the call. */
	item: string;
	attempt: number;
	agent: string;
	/** Exact `provider/id[@upstream]` identity. */
	route: string;
	/** Exact engine thinking level; absent only for a model without an effort surface. */
	level?: string;
	/** Opaque subscription pool key; null when unproven. */
	pool: string | null;
	/** Holds the policy reserved for this item (one per claimed row of a multi-row item). */
	holds: string[];
	/** Strict credential binding; absent for a key-only provider. */
	credentials?: ManagedCredentials;
	/** Host-execution metadata for `harness: "antigravity"` items; never serialized to policy. */
	hostExec?: ManagedHostExecBinding;
	/** Set when the host placed this child on another Mac. */
	remote?: ManagedRemoteBinding;
	/**
	 * Journal attempt of an item that claims plan rows. The send gate asks the journal whether that
	 * attempt is still live, so a phase that ended (or replaced it) stops the child before a byte is sent.
	 */
	journalAttempt?: string;
	/** Requires the live, revocable RPC admission at every native send. */
	hostTask?: true;
	/** One-based plan rows this item claimed. */
	rows?: number[];
	/** What the policy said about its choice (class, tier, reason); informational, never authority. */
	decision?: ManagedDecisionFacts;
}

/** The policy's own description of a decision, echoed into the task result. */
export interface ManagedDecisionFacts {
	class?: string;
	tier?: string;
	reason?: string;
}

/**
 * A spawn that keeps its own model chain: a legacy specialist ({@link SPECIALIST_AGENTS}) or the
 * child of a system job (a `/security` scan). The child session runs ungated.
 */
export interface ManagedExemptAuthorization {
	kind: "exempt";
	agent: string;
	reason: "specialist" | "system-job";
}

export type ManagedAuthorization = ManagedRouteAuthorization | ManagedExemptAuthorization;

/** One route offered to the policy for an agent. `credentials` stays inside the engine. */
export interface ManagedOffer {
	offer: string;
	harness: ManagedHarness;
	route: string;
	displayName: string;
	levels: string[];
	pool: string | null;
	credentials?: ManagedCredentials;
}

/** A tracked plan phase bound by `begin_plan_phase`. */
export interface ManagedPhaseBinding {
	cwd: string;
	path: string;
	phase: number;
	digest: string;
	generation: number;
	difficulty?: string;
	/** One-based ordinals of the phase's assignment rows, in plan order. */
	ordinals: number[];
}

/** Hold settlement outcomes (`op: "settle"`). */
export type HoldOutcome = "live" | "refused-pre-spend" | "spent" | "abandoned";

/** Route, level and fallback flag a child's primary turn actually ran on. */
export interface ServedRoute {
	/** Exact `provider/id[@upstream]` identity. */
	route: string;
	/** Effective thinking level; absent for a model without an effort surface. */
	level?: string;
	/** Omitted only when an honest `runtime-readback` host adapter did not report the flag. */
	isFallback?: boolean;
	/** Attestation mode; `native-stream` (or absent) for OMP, `runtime-readback` for native Antigravity. */
	attestation?: ServingAttestation;
	/** Unmodified ACP stop reason observed by a `runtime-readback` host adapter. */
	rawStopReason?: string | null;
	/**
	 * Opaque subscription pool of the credential the auth layer resolved for the request: a pool key,
	 * `null` when that login's pool is unprovable, absent when no stored login served it (a key-only
	 * provider). When requests used different pools, the first that differs from the authorized one.
	 * Never shown to the coordinator.
	 */
	pool?: string | null;
}

/**
 * One pre-`borg.37` assignment Borg reconciled from the original root's own
 * records. It is deliberately not a `verified` settlement: the engine never
 * observed the primary turn, so the commit gate writes a separate
 * `Legacy-Route` trailer and the journal keeps no fabricated attempt.
 */
export interface ManagedLegacyCoverage {
	ordinal: number;
	/** Exact `provider/id[@upstream]` identity from the old structured job result. */
	route: string;
	/** Effective thinking level; absent for a model without an effort surface. */
	level?: string;
	/** SHA-256 over the legacy journal records and the policy claim. */
	evidence: string;
}

/** One row of the phase Borg already holds (policy `phase` answer, amendment C2). */
export interface HeldRow {
	ordinal: number;
	/** Attempt generation the claim was made at. */
	generation: number;
	hold: string;
	state: "live" | "spent" | "released" | "abandoned";
}

/**
 * What the executor observed of one attempt: the child session and the primary turn that produced
 * output in it (`served: null` = no primary turn settled with output, whatever the bootstrap selector says).
 */
export interface ManagedServedEvidence {
	sessionId: string;
	served: ServedRoute | null;
	/** Pre-prompt readback route carried on cancelled native writers strictly for author exclusion. */
	configuredRoute?: string;
	/** Confirmed pre-spend route unavailability observed before any prompt/model dispatch. */
	preSpendUnavailable?: true;
	/** Canonical Borg `CONFIRMED_UNAVAILABLE` reason paired with `preSpendUnavailable: true`. */
	unavailableReason?: string;
}

/** How one attempt ended. `verified` is the only state that covers a plan row. */
export type SettlementState = "verified" | "unverified" | "failed" | "cancelled" | "abandoned";

/** The `managed` block of a settled task result: no quota percentages, account identifiers or pool keys. */
export interface ManagedResultBlock {
	class?: string;
	tier?: string;
	reason?: string;
	chosen: { route: string; level?: string };
	served: { route: string; level?: string } | null;
	usage: "unknown" | { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Whether the attempt may have spent quota (false lets hosts clear pre-spend cancellations). */
	spendPossible?: boolean;
	/** Pre-prompt readback route carried on cancelled native writers strictly for author exclusion. */
	configuredRoute?: string;
	/** Confirmed pre-spend route unavailability (explicit `spendPossible: false`, never post-spend). */
	preSpendUnavailable?: true;
	/** Canonical Borg `CONFIRMED_UNAVAILABLE` reason paired with `preSpendUnavailable: true`. */
	unavailableReason?: string;
	state: SettlementState;
}
