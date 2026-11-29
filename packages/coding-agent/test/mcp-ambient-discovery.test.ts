/**
 * `mcp.ambientDiscovery: false` (Borg's scoped MCP) keeps the servers someone
 * chose for this session — the `.mcp.json` of an `--extension`/`-e` package
 * (Borg's Desktop Control driver), project configs, and omp's own `mcp.json` —
 * and drops servers from packages nobody passed for this session.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { isAmbientMcpSource, loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { getConfigRootDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery";

const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

async function writeMcp(dir: string, file: string, servers: Record<string, unknown>): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, file), JSON.stringify({ mcpServers: servers }, null, 2));
}

const stdio = (command: string) => ({ type: "stdio", command, args: [] });

describe("mcp.ambientDiscovery", () => {
	let root = "";
	let projectDir = "";
	let agentDir = "";
	let borgExtension = "";
	let installedExtension = "";
	let originalHome: string | undefined;

	beforeEach(async () => {
		originalHome = process.env.HOME;
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-ambient-"));
		const home = path.join(root, "home");
		projectDir = path.join(root, "project");
		agentDir = path.join(root, "agent");
		borgExtension = path.join(root, "runtime", "borg-omp-extension");
		installedExtension = path.join(root, "installed", "some-extension");
		await fs.mkdir(home, { recursive: true });
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(agentDir);
		clearFsCache();
		await writeMcp(borgExtension, ".mcp.json", { "cua-driver": stdio("/opt/cua-driver") });
		await writeMcp(installedExtension, ".mcp.json", { "installed-tools": stdio("/opt/installed") });
		await writeMcp(path.join(projectDir, ".omp"), "mcp.json", { "workspace-db": stdio("/opt/db") });
		await writeMcp(agentDir, "mcp.json", { "profile-search": stdio("/opt/search") });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		clearFsCache();
		if (originalAgentDirEnv) setAgentDir(originalAgentDirEnv);
		else {
			setAgentDir(fallbackAgentDir);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		await removeWithRetries(root);
	});

	function roots(): EffectiveExtensionRoots {
		return { explicit: [borgExtension], mode: "merge", configured: [installedExtension], configuredLevel: "user" };
	}

	test("on (default): every source loads, including the configured extension package", async () => {
		const result = await loadAllMCPConfigs(projectDir, { filterExa: false, extensionRoots: roots() });
		expect(Object.keys(result.configs).sort()).toEqual(
			["cua-driver", "installed-tools", "profile-search", "workspace-db"].sort(),
		);
	});

	test("off: keeps the -e Desktop Control driver, workspace and omp profile servers; drops the rest", async () => {
		const result = await loadAllMCPConfigs(projectDir, {
			filterExa: false,
			extensionRoots: roots(),
			ambientDiscovery: false,
		});
		expect(Object.keys(result.configs).sort()).toEqual(["cua-driver", "profile-search", "workspace-db"].sort());
		expect(result.configs["cua-driver"]).toMatchObject({ command: "/opt/cua-driver" });
		expect(result.sources["cua-driver"]?.provider).toBe("omp-plugins");
	});

	test("off with no -e driver and project config off: zero servers", async () => {
		await fs.rm(path.join(agentDir, "mcp.json"));
		const result = await loadAllMCPConfigs(projectDir, {
			filterExa: false,
			enableProjectConfig: false,
			extensionRoots: { ...roots(), explicit: [] },
			ambientDiscovery: false,
		});
		expect(Object.keys(result.configs)).toEqual([]);
	});

	test("isAmbientMcpSource classifies by provider, level and explicit root", () => {
		const explicit = new Set([borgExtension]);
		const meta = (provider: string, file: string, level: "user" | "project" | "native") => ({
			provider,
			providerName: provider,
			path: file,
			level,
		});
		expect(isAmbientMcpSource(meta("omp-plugins", path.join(borgExtension, ".mcp.json"), "user"), explicit)).toBe(
			false,
		);
		expect(
			isAmbientMcpSource(meta("omp-plugins", path.join(installedExtension, ".mcp.json"), "user"), explicit),
		).toBe(true);
		expect(isAmbientMcpSource(meta("claude-plugins", "/plugins/x/.mcp.json", "user"), explicit)).toBe(true);
		expect(isAmbientMcpSource(meta("native", path.join(agentDir, "mcp.json"), "user"), explicit)).toBe(false);
		expect(isAmbientMcpSource(meta("claude", "/repo/.claude/mcp.json", "project"), explicit)).toBe(false);
	});
});
