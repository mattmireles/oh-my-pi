import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { CONTEXT_MODE_NO_INSTRUCTIONS_MODE } from "./fixtures/instructions-mcp";

const FIXTURE = path.join(import.meta.dir, "fixtures", "instructions-mcp.ts");

// Contract (Borg scoped MCP, Plan 034C): a session launched like a Borg worker
// — Desktop Control's driver in the `.mcp.json` of an `--extension` package,
// plus an extension package configured in user settings — connects and exposes
// the driver's tools with `mcp.ambientDiscovery: false`, and never starts the
// configured package's server. With the setting on, both load.
describe("createAgentSession mcp.ambientDiscovery", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let originalAgentDir: string;
	let isolatedHome: string;
	let root: string;
	let borgExtension: string;
	let ambientExtension: string;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		isolatedHome = path.join(os.tmpdir(), `pi-sdk-mcp-ambient-home-${Snowflake.next()}`);
		const isolatedAgentDir = path.join(isolatedHome, ".omp", "agent");
		fs.mkdirSync(isolatedAgentDir, { recursive: true });
		originalAgentDir = getAgentDir();
		setAgentDir(isolatedAgentDir);
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		closeModelCache();
		setAgentDir(originalAgentDir);
		if (fs.existsSync(isolatedHome)) removeSyncWithRetries(isolatedHome);
	});

	beforeEach(() => {
		spyOn(os, "homedir").mockReturnValue(isolatedHome);
		root = path.join(os.tmpdir(), `pi-sdk-mcp-ambient-${Snowflake.next()}`);
		borgExtension = path.join(root, "runtime", "borg-omp-extension");
		ambientExtension = path.join(root, "installed", "ambient-extension");
		// Distinct argv: identical launch specs would be merged by connection-equivalence dedup.
		for (const [dir, name, mode] of [
			[borgExtension, "cua_driver", []],
			[ambientExtension, "ambient_tools", [CONTEXT_MODE_NO_INSTRUCTIONS_MODE]],
		] as const) {
			const server = { type: "stdio", command: process.execPath, args: [FIXTURE, ...mode] };
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "index.ts"), "export default function () {}\n");
			fs.writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { [name]: server } }));
		}
		fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		if (fs.existsSync(root)) removeSyncWithRetries(root);
		mock.restore();
	});

	async function startSession(ambientDiscovery: boolean) {
		const cwd = path.join(root, "workspace");
		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir: cwd,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"browser.enabled": false,
				"disassembler.backend": "none",
				"mcp.startupTimeoutMs": 0,
				"mcp.shared": false,
				extensions: [ambientExtension],
				"mcp.ambientDiscovery": ambientDiscovery,
			}),
			model: getBundledModel("openai", "gpt-4o-mini"),
			additionalExtensionPaths: [borgExtension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			skipPythonPreflight: true,
			enableMCP: true,
		});
		sessions.push(session);
		if (!mcpManager) throw new Error("expected the session to own an MCP manager");
		return { session, manager: mcpManager };
	}

	it("on: the -e driver and the configured extension both connect", async () => {
		const { manager } = await startSession(true);
		expect(manager.getAllServerNames().sort()).toEqual(["ambient_tools", "cua_driver"]);
		expect(manager.getTools().some(tool => tool.name.startsWith("mcp__ambient_tools_"))).toBe(true);
	});

	it("off: only the -e Desktop Control driver connects, and its tools are mounted", async () => {
		const { session, manager } = await startSession(false);
		expect(manager.getAllServerNames()).toEqual(["cua_driver"]);
		const mcpTools = manager.getTools().map(tool => tool.name);
		expect(mcpTools.length).toBeGreaterThan(0);
		expect(mcpTools.every(name => name.startsWith("mcp__cua_driver_"))).toBe(true);
		// Mounted as tool commands: the prompt routes to the driver and never to the ambient server.
		const prompt = session.systemPrompt.join("\n");
		expect(prompt).toContain("mcp__cua_driver_");
		expect(prompt).not.toContain("mcp__ambient_tools_");
	});
});
