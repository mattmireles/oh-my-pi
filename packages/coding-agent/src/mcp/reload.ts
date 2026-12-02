import { clearCache as clearFsCache } from "../capability/fs";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { Settings } from "../config/settings";
import type { MCPDiscoverOptions, MCPLoadResult, MCPManager } from "./manager";
import { cfgMcpEnableProjectConfig } from "./settings";
import { resolveMCPTransformContext } from "./transforms";

/** The session surface an MCP reconnect rebinds. */
export interface MCPReloadHost {
	setMCPPromptCommands(commands: LoadedCustomCommand[]): void;
	refreshMCPTools(mcpTools: CustomTool[]): Promise<void>;
}

/**
 * Reconnect every configured server of `manager` and rebind `host`'s MCP tools, so
 * config edits (and a cwd the manager was re-pointed at) take effect without a restart.
 */
export async function reconnectMCPServers(
	manager: MCPManager,
	host: MCPReloadHost,
	options: MCPDiscoverOptions,
): Promise<MCPLoadResult> {
	await manager.disconnectAll();
	// Prompt enrichment is asynchronous. Clear commands before rediscovery so
	// removed/disabled servers cannot leave stale `/server:prompt` entries;
	// newly loaded prompts repopulate them through the manager callback.
	host.setMCPPromptCommands([]);
	// External edits to mcp.json (not via writeMCPConfigFile) otherwise
	// keep stale env/command after reload.
	clearFsCache();
	const result = await manager.discoverAndConnect(options);
	await host.refreshMCPTools(manager.getTools());
	return result;
}

/** The session surface a full reload reads its discovery filters from. */
export interface MCPSessionReloadHost extends MCPReloadHost {
	readonly effectiveExtensionRoots: EffectiveExtensionRoots;
	getEvalPreludes(): readonly { name: string }[];
	getActiveToolNames(): string[];
}

/**
 * `/mcp reload` for every mode: rediscover `.mcp.json` (project, user and extension roots) and reconnect,
 * with startup's discovery filters, so a host that writes an extension root's `.mcp.json` into a running
 * session reaches it without a restart. Shared by the TUI controller and the RPC/ACP text handler.
 */
export function reloadSessionMCPServers(
	manager: MCPManager,
	session: MCPSessionReloadHost,
	settings: Settings,
): Promise<MCPLoadResult> {
	return reconnectMCPServers(manager, session, {
		enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
		filterExa: true,
		filterBrowser: session.getEvalPreludes().some(definition => definition.name === "browser"),
		builtinTransforms: resolveMCPTransformContext(settings, {
			evalActive: session.getActiveToolNames().includes("eval"),
		}),
		extensionRoots: session.effectiveExtensionRoots,
	});
}
