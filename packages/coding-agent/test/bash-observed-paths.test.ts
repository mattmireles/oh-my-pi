/**
 * The bash tool journals a file its command names when a spawned program changed it: read once when a
 * foreground call returns, and when a job that went to the background settles (not when the call returns).
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type FileChangeReport } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

/** A git repository (observation reports only what git tracks) and a bash tool that collects its reports. */
async function setup(autoBackgroundMs: number): Promise<{ tool: BashTool; repo: string; reports: FileChangeReport[] }> {
	const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-bash-observed-")));
	tempDirs.push(repo);
	await Bun.spawn(["git", "-C", repo, "init", "-q"], { stdout: "ignore", stderr: "ignore" }).exited;
	const reports: FileChangeReport[] = [];
	const session = {
		cwd: repo,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionId: () => "observed-paths",
		getAgentId: () => null,
		asyncJobManager: new AsyncJobManager({ retentionMs: 0 }),
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": true,
			"bash.autoBackground.thresholdMs": autoBackgroundMs,
		}),
		getClientBridge: () => undefined,
		recordFileChange: (change: FileChangeReport) => reports.push(change),
	} as unknown as ToolSession;
	return { tool: new BashTool(session), repo, reports };
}

/** Waits until `ready()` holds, up to `limitMs`. */
async function until(ready: () => boolean, limitMs = 10_000): Promise<void> {
	const deadline = Date.now() + limitMs;
	while (!ready() && Date.now() < deadline) await Bun.sleep(25);
}

describe.skipIf(process.platform === "win32")("bash tool observed paths", () => {
	it("journals what a spawned program wrote to a file the command names, once, when the call returns", async () => {
		const { tool, repo, reports } = await setup(30_000);
		await tool.execute("call-1", { command: "/bin/sh -c 'echo made > out.txt'" });
		const observed = reports.filter(report => report.observedSince !== undefined);
		expect(observed.map(report => [path.basename(report.path), report.before, report.after])).toEqual([
			["out.txt", null, "made\n"],
		]);
		expect(observed[0]?.path).toBe(path.join(repo, "out.txt"));
	});

	it("reads a job that went to the background when it settles, not when the call returns", async () => {
		const { tool, reports } = await setup(300);
		const result = await tool.execute("call-2", { command: "/bin/sh -c 'sleep 1.5; echo late > late.txt'" });
		expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("\n")).toContain("ackground");
		expect(reports.filter(report => report.observedSince !== undefined)).toEqual([]);
		await until(() => reports.some(report => report.observedSince !== undefined));
		expect(reports.filter(report => report.observedSince !== undefined).map(report => report.after)).toEqual([
			"late\n",
		]);
	}, 20_000);
});
