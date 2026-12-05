import {
	currentShardSession,
	enterShardProcess,
	getLaunchProjectDir,
	getProjectDir,
	setProjectDir,
	shardProjectDirFallbackCount,
	withShardSession,
} from "@oh-my-pi/pi-utils";
import { installShardGuards } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-shard-guards";

const launch = process.cwd();
const result: Record<string, unknown> = {};
const name = (fn: () => unknown): string => {
	try {
		return String(fn());
	} catch (error) {
		return error instanceof Error ? error.name : "thrown";
	}
};

// Strict first (the test engine's mode): even inside a session the default is refused.
installShardGuards({ strict: true, trapCwd: false });
const scope = { sessionId: "s", cwd: "/tmp/session-cwd" };
result.outsideSession = name(() => getProjectDir());
result.insideSessionStrict = name(() => withShardSession(scope, () => getProjectDir()));
// The loose policy answers a session's cwd and counts it.
enterShardProcess({ strict: false });
result.insideSessionLoose = withShardSession(scope, () => getProjectDir());
result.fallbacks = shardProjectDirFallbackCount();
result.setProjectDir = name(() => setProjectDir("/tmp"));
result.exit = name(() => process.exit(7));
result.chdir = name(() => process.chdir("/tmp"));
result.launchDir = getLaunchProjectDir() === launch || getLaunchProjectDir() === require("node:fs").realpathSync(launch) ? "launch-dir-is-process-cwd" : getLaunchProjectDir();
void currentShardSession;
console.log(JSON.stringify(result));
