import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ManagedRoot } from "@oh-my-pi/pi-coding-agent/task/managed/roots";
import { parseSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/managed/policy-argv";

// Real RPC dispatch over one session under the test's temp root (argv[2]); argv[3] = "managed" registers
// the session as a managed root the way `createAgentSession` does for `--subagent-policy`.
const root = process.argv[2];
if (!root || root.startsWith("-")) throw new Error("managed-rpc-agent: expected the temp root as the first argument");
process.chdir(root);
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"), {
	usagePoolKeyPath: path.join(cwd, "usage-pool.key"),
});
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});
if (process.argv[3] === "managed") new ManagedRoot(["/usr/bin/false"]).attach(() => session.sessionId);
if (process.argv[3] === "paired")
	new ManagedRoot(["/usr/bin/false", "--protocol", "2"]).attach(() => session.sessionId);
if (process.argv[3] === "blocked")
	new ManagedRoot(parseSubagentPolicy('{"blocked":"offline","protocol":2}')).attach(() => session.sessionId);
await runRpcMode(session);
