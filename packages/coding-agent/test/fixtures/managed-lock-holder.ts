import { acquireWorktreeCommitLock } from "@oh-my-pi/pi-coding-agent/task/managed/worktree-lock";

// Holds the managed commit lock of the worktree whose git dir is argv[2] until the process is killed.
const gitDir = process.argv[2];
if (!gitDir) throw new Error("managed-lock-holder: expected the git dir as the first argument");
await acquireWorktreeCommitLock(gitDir);
process.stdout.write("locked\n");
await new Promise<never>(() => {});
