/**
 * `switch_worktree`: lets an interactive managed root move the same OMP session
 * to another registered checkout of its repository, or create a fresh clean
 * worktree from HEAD. The tool only validates and schedules the move; the
 * session performs it at the exclusive post-tool boundary before the next model
 * request (`AgentSession` `onTurnEnd`), so no extension or tool is torn down
 * inside a running call. Bound plan phases and active phase commits refuse the
 * switch before anything is created.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { randomUUID } from "node:crypto";
import { getWorktreeDir, pathIsWithin, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { Settings } from "../../config/settings";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import { createSessionWorktree } from "../../session/session-worktree";
import { pendingWorktreeSwitch, setPendingWorktreeSwitch } from "../../session/worktree-switch-state";
import { worktreeFamily } from "../../worktree/worktrees";
import type { ManagedRoot } from "./roots";
import { writePolicyRefusal } from "../write-policy";

const switchWorktreeSchema = type({
	"path?": type("string").describe("Existing registered checkout of this repository (absolute or relative to the session cwd)"),
	"branch?": type("string").describe("Create a fresh clean worktree from HEAD on this branch (generated when omitted)"),
});

const BRANCH_PATTERN = /^[A-Za-z0-9._\/-]+$/;

function defaultBranch(): string {
	return `borg/chat-${randomUUID().slice(0, 8)}`;
}

function validateBranch(branch: string): string {
	const trimmed = branch.trim();
	if (
		trimmed.length === 0 ||
		trimmed.length > 128 ||
		trimmed.startsWith("-") ||
		trimmed.endsWith("/") ||
		trimmed.includes("..") ||
		trimmed.includes("//") ||
		!BRANCH_PATTERN.test(trimmed)
	) {
		throw new Error(
			"Enter a valid new branch name (letters, digits, . _ / -, no leading '-' and no '..').",
		);
	}
	return trimmed;
}

function refuse(reason: string): never {
	throw new Error(reason);
}

export function createSwitchWorktreeTool(root: ManagedRoot): CustomTool<typeof switchWorktreeSchema> {
	return {
		name: "switch_worktree",
		label: "Switch Worktree",
		description:
			"Move this same chat to another registered Git worktree of its repository, or create a fresh clean worktree from HEAD. Use it when the user asks to switch checkouts or when execute-plan needs an isolated tree before binding a phase. It never stashes, copies or discards local changes, and refuses a bound phase.",
		parameters: switchWorktreeSchema,
		loadMode: "essential",
		approval: "exec",
		async execute(_toolCallId, params, _onUpdate, ctx) {
			if (root.writePolicy === "read-only-strict") {
				refuse(writePolicyRefusal(root.writePolicy, "switch_worktree"));
			}
			const cwd = ctx.sessionManager.getCwd();
			const settings = ctx.settings ?? (await Settings.current) ?? undefined;
			const call = ctx.toolCall;
			if (call && call.total > 1) {
				refuse(
					"switch_worktree must run alone in its own tool batch. Let the other tools finish, then call switch_worktree alone so the move lands before the next model request.",
				);
			}
			const bound = root.bindings.get(cwd);
			if (bound) {
				refuse(
					`Cannot switch worktree while phase ${bound.phase} of ${bound.path} is bound here. Finish that phase in place, then retry switch_worktree.`,
				);
			}
			if (root.hasActivePhaseCommit()) {
				refuse(
					"Cannot switch worktree while a phase commit is in flight. Wait for the commit to finish, then retry switch_worktree.",
				);
			}
			if (pendingWorktreeSwitch(ctx.sessionManager)) {
				refuse(
					"A worktree switch is already scheduled for this chat. Wait for it to land before requesting another.",
				);
			}
			const hasPath = params.path !== undefined && params.path.trim() !== "";
			const hasBranch = params.branch !== undefined;
			if (hasPath === hasBranch) {
				refuse("Pass exactly one of `path` (an existing registered worktree) or `branch` (create a fresh worktree).");
			}
			const family = await worktreeFamily(cwd, settings);
			if (!family) refuse(`Not inside a Git repository: ${cwd}`);

			if (hasPath) {
				const requested = path.resolve(cwd, params.path!.trim());
				let targetRoot: string;
				try {
					targetRoot = await fs.realpath(requested);
				} catch {
					refuse(`That checkout no longer exists: ${requested}`);
				}
				const stat = await fs.stat(targetRoot).catch(() => undefined);
				if (!stat?.isDirectory()) refuse(`That checkout is not a directory: ${targetRoot}`);
				const targetGit = vcs.git(targetRoot);
				if (!targetGit) refuse(`Not a Git checkout: ${targetRoot}`);
				const primary = resolveEquivalentPath(targetGit.primaryRoot());
				if (primary !== resolveEquivalentPath(family.primary)) {
					refuse(`That checkout belongs to another repository (${targetGit.primaryRoot()}).`);
				}
				const isPrimary = resolveEquivalentPath(targetRoot) === resolveEquivalentPath(family.primary);
				const location = isPrimary
					? { root: family.primary }
					: family.locations.find(loc => {
							if (loc.removed || loc.offline) return false;
							return pathIsWithin(loc.root, targetRoot) || pathIsWithin(targetRoot, loc.root);
						});
				if (!location) {
					refuse(`That folder is not a registered worktree of ${family.primary}: ${targetRoot}`);
				}
				const locationRoot = resolveEquivalentPath(location.root);
				if (resolveEquivalentPath(targetRoot) !== locationRoot && !pathIsWithin(locationRoot, targetRoot)) {
					refuse(`That folder is not a registered worktree of ${family.primary}: ${targetRoot}`);
				}
				const relative = path.relative(location.root, targetRoot);
				const wanted = path.join(location.root, family.prefix);
				const target = relative === "" && family.prefix !== "" ? wanted : targetRoot;
				const targetStat = await fs.stat(target).catch(() => undefined);
				if (!targetStat?.isDirectory()) {
					refuse(`That checkout does not contain this chat's subfolder: ${target}`);
				}
				const checked = vcs.git(target);
				if (!checked || resolveEquivalentPath(checked.primaryRoot()) !== resolveEquivalentPath(family.primary)) {
					refuse(`That checkout is no longer part of this repository: ${target}`);
				}
				const branch = (await checked.currentBranch().catch(() => undefined)) ?? undefined;
				setPendingWorktreeSwitch(ctx.sessionManager, {
					target,
					...(branch ? { branch } : {}),
					created: false,
					sourceCwd: cwd,
				});
				return {
					content: [
						{
							type: "text",
							text: `Scheduled switch to existing worktree ${target}${branch ? ` on ${branch}` : ""}. The session moves there before the next model request; continue with the user's request after it lands.`,
						},
					],
					details: { target, branch, created: false },
				};
			}

			if (!settings) refuse("Settings are unavailable; cannot create a fresh worktree. Retry from an interactive session.");
			const branch = validateBranch(params.branch && params.branch.trim() !== "" ? params.branch : defaultBranch());
			const created = await createSessionWorktree(cwd, settings, branch, {
				keepChanges: false,
				session: ctx.sessionManager.getSessionId(),
			});
			const target = created.path;
			const managedRoot = getWorktreeDir("");
			if (!pathIsWithin(resolveEquivalentPath(managedRoot), resolveEquivalentPath(target))) {
				refuse(`Refusing to switch to a worktree outside the managed root: ${target}`);
			}
			const targetStat = await fs.stat(path.join(target, family.prefix)).catch(() => undefined);
			if (!targetStat?.isDirectory()) {
				refuse(`The new worktree does not contain this chat's subfolder: ${path.join(target, family.prefix)}`);
			}
			const finalTarget = family.prefix ? path.join(target, family.prefix) : target;
			const verified = vcs.git(finalTarget);
			if (!verified || resolveEquivalentPath(verified.primaryRoot()) !== resolveEquivalentPath(family.primary)) {
				refuse(`The new worktree did not register to this repository: ${target}`);
			}
			setPendingWorktreeSwitch(ctx.sessionManager, {
				target: finalTarget,
				branch,
				created: true,
				sourceCwd: cwd,
			});
			return {
				content: [
					{
						type: "text",
						text: `Created fresh clean worktree ${finalTarget} on branch ${branch} from ${cwd}'s HEAD and scheduled the switch. The session moves there before the next model request; continue with the user's request after it lands.`,
					},
				],
				details: { target: finalTarget, branch, created: true },
			};
		},
	};
}
