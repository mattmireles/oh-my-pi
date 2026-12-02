import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callTool } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TOOL_NAME } from "./fixtures/delayed-tool-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "delayed-tool-mcp.ts");

beforeEach(disposeLocalMcpHost);
afterEach(disposeLocalMcpHost);

// RPC and ACP hosts (Borg writes an extension root's `.mcp.json` into a running worker) need `/mcp reload`
// to rediscover servers, not only refresh the command list.
describe("text-mode /mcp reload", () => {
	it("rediscovers servers added since startup and binds their tools to the running session", async () => {
		let configs: Record<string, MCPStdioServerConfig> = {};
		const manager = new MCPManager(process.cwd(), async () => ({ configs, sources: {}, exaApiKeys: [] }));
		await manager.discoverAndConnect();
		expect(manager.getAllServerNames()).toEqual([]);

		const refreshMCPTools = vi.fn(async () => {});
		const output: string[] = [];
		const runtime = {
			session: {
				refreshMCPTools,
				setMCPPromptCommands: () => {},
				effectiveExtensionRoots: { roots: [] },
				getEvalPreludes: () => [],
				getActiveToolNames: () => [],
			},
			settings: Settings.isolated({}),
			cwd: process.cwd(),
			mcpManager: manager,
			output: (text: string) => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		} as unknown as SlashCommandRuntime;

		configs = { added: { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] } };
		try {
			expect(await executeAcpBuiltinSlashCommand("/mcp reload", runtime)).toEqual({ consumed: true });
			expect(output[0]).toStartWith("MCP reload complete.");
			expect(refreshMCPTools).toHaveBeenCalled();
			const connection = await manager.waitForConnection("added");
			expect(manager.getConnectedServers()).toEqual(["added"]);
			expect((await callTool(connection, TOOL_NAME)).isError).not.toBe(true);
		} finally {
			await manager.disconnectAll();
		}
	}, 10_000);
});
