/**
 * Trusted `--write-policy` enforcement (Plan 098 Phase 4).
 *
 * Free of runtime imports from `@oh-my-pi/pi-utils` so `cli/flag-tables.ts` can
 * import it before profile bootstrap without triggering `.env` loading.
 *
 * Cross-file callers: `cli/args.ts`, `cli/flag-tables.ts`, `main.ts`, `sdk.ts`,
 * `session/agent-session.ts`, `session/session-tools.ts`, `task/managed/roots.ts`,
 * `task/managed/dispatch.ts`, `task/managed/begin-plan-phase.ts`,
 * `task/managed/commit-gate.ts`, `task/managed/worktree-switch.ts`,
 * `modes/rpc/rpc-mode.ts`, `modes/rpc/rpc-managed-tasks.ts`, `modes/rpc/rpc-subagents.ts`.
 */
import { CliUsageError } from "../cli/usage-error";

export type WritePolicy = "read-write" | "read-only-delegate" | "read-only-strict";

export const WRITE_POLICIES: readonly WritePolicy[] = [
	"read-write",
	"read-only-delegate",
	"read-only-strict",
];

/**
 * Pure read-only built-in tools verified in `tools/builtin-names.ts` and `tools/registry.ts`.
 * `lsp` is intentionally excluded because it exposes mutating actions (`rename`, `rename_file`,
 * `code_actions` with `apply: true`, and `workspace/applyEdit`).
 * No `fetch`/`web_fetch` built-in exists; URL fetching runs through `read`.
 */
export const STRICT_CHILD_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"glob",
	"find",
	"ast_grep",
	"web_search",
	"ask",
	"yield",
	"wait",
]);

/**
 * Parent tools allowed under non-default write postures (`read-only-delegate` and
 * `read-only-strict`). Adds `task` so the parent can delegate (writers under
 * `read-only-delegate`, strict read-only children under `read-only-strict`).
 */
export const PARENT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	...STRICT_CHILD_READ_ONLY_TOOLS,
	"task",
]);

/** Parse and validate `--write-policy`; throws `CliUsageError` and never falls back to `read-write`. */
export function parseWritePolicy(raw: string): WritePolicy {
	const match = WRITE_POLICIES.find(policy => policy === raw);
	if (match === undefined) {
		throw new CliUsageError(
			`Invalid --write-policy value: ${JSON.stringify(raw)}. Expected one of: ${WRITE_POLICIES.join(", ")}.`,
		);
	}
	return match;
}

/** Returns the positive tool allowlist for `policy`, or `null` when unrestricted (`read-write`). */
export function allowedToolsForWritePolicy(
	policy: WritePolicy,
	isStrictReadOnlyChild = false,
): ReadonlySet<string> | null {
	if (policy === "read-write") return null;
	if (isStrictReadOnlyChild) return STRICT_CHILD_READ_ONLY_TOOLS;
	return PARENT_READ_ONLY_TOOLS;
}

/** True when `toolName` is allowed under `policy` (and strict child lock when `isStrictReadOnlyChild` is true). */
export function isToolAllowedUnderWritePolicy(
	toolName: string,
	policy: WritePolicy,
	isStrictReadOnlyChild = false,
): boolean {
	const allowed = allowedToolsForWritePolicy(policy, isStrictReadOnlyChild);
	return allowed === null ? true : allowed.has(toolName);
}

/**
 * Fail-closed check for any subagent spawn, continuation, or revival under `read-only-strict`.
 * Refuses isolation, custom/eval tools, non-empty `spawns` widening, empty/missing allowlists,
 * and any tool outside `STRICT_CHILD_READ_ONLY_TOOLS`.
 */
export function strictReadOnlyViolation(
	agentName: string,
	tools: readonly string[] | undefined,
	isolated = false,
	spawns?: string | readonly string[] | undefined,
	customTools?: readonly unknown[] | undefined,
): string | null {
	if (isolated === true) {
		return `Write policy read-only-strict refuses isolated worktree creation for agent "${agentName}".`;
	}
	if (customTools && customTools.length > 0) {
		return `Write policy read-only-strict refuses custom or eval-defined tools for agent "${agentName}".`;
	}
	if (
		spawns !== undefined &&
		(typeof spawns === "string" ? spawns.trim().length > 0 : spawns.length > 0)
	) {
		return `Write policy read-only-strict refuses agent "${agentName}" because it declares nested spawns (${Array.isArray(spawns) ? spawns.join(", ") : spawns}).`;
	}
	if (!tools || tools.length === 0) {
		return `Write policy read-only-strict refuses agent "${agentName}" because it does not declare an explicit read-only tool allowlist.`;
	}
	const disallowed = tools.filter(tool => !STRICT_CHILD_READ_ONLY_TOOLS.has(tool));
	if (disallowed.length > 0) {
		return `Write policy read-only-strict refuses agent "${agentName}" due to disallowed tool(s): ${disallowed.join(", ")}.`;
	}
	return null;
}

/**
 * Shared refusal helper for RPC commands and managed tools barred under non-default postures.
 */
export function writePolicyRefusal(policy: WritePolicy, action: string): string {
	return `Write policy ${policy} refuses ${action}.`;
}

/** Prefix wrapped around `harnessId` on disk so Epoch-2 BorgMac builds refuse to spawn protected chats. */
export const QUARANTINE_HARNESS_PREFIX = "quarantined:epoch3:";

/**
 * Unwraps `"quarantined:epoch3:<policy>:<harnessId>"` back to its inner `harnessId` and posture.
 * Malformed or `read-write` envelopes are returned unchanged without `writePolicy` so strict checks fail closed.
 */
export function unwrapQuarantinedHarnessId(raw: string): { harnessId: string; writePolicy?: WritePolicy } {
	if (!raw.startsWith(QUARANTINE_HARNESS_PREFIX)) return { harnessId: raw };
	const rest = raw.slice(QUARANTINE_HARNESS_PREFIX.length);
	const colon = rest.indexOf(":");
	if (colon === -1) return { harnessId: raw };
	const policy = rest.slice(0, colon);
	const inner = rest.slice(colon + 1);
	if (!inner || (policy !== "read-only-delegate" && policy !== "read-only-strict")) {
		return { harnessId: raw };
	}
	return { harnessId: inner, writePolicy: policy };
}

/** Strictness ordering used to ensure a looser execution root never serves a stricter chat lease. */
export function writePolicyRank(policy: WritePolicy): 0 | 1 | 2 {
	if (policy === "read-only-strict") return 2;
	if (policy === "read-only-delegate") return 1;
	return 0;
}
