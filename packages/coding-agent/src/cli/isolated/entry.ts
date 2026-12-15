import * as fs from "node:fs";
import * as path from "node:path";
import { CODEX_CLIENT_VERSION } from "@oh-my-pi/pi-catalog/wire/codex";
import type * as Log from "@oh-my-pi/pi-utils/logger";
import { loginAccount } from "./account";
import type * as Dispatch from "./dispatch";
import type * as Loop from "./loop";

const capabilities = {
	protocol: "borg.omp.isolated-subscription.v1",
	operations: ["probe", "borg.omp.librarian-once.v1"],
};

// Probe refusals share one public frame. Only the exit status identifies the failed stage.
const probeExit = { profile_boundary: 1, bootstrap: 2, database: 3, eligibility: 4, projection: 5 } as const;

function refuse(error: string, status = 1): number {
	process.stdout.write(`${JSON.stringify({ error })}\n`);
	return status;
}

async function readPrompt(): Promise<string> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let prompt = "";
	let size = 0;
	for await (const chunk of Bun.stdin.stream()) {
		size += chunk.byteLength;
		if (size > 1024 * 1024) throw new Error("prompt limit");
		prompt += decoder.decode(chunk, { stream: true });
	}
	prompt += decoder.decode();
	if (!prompt.trim()) throw new Error("empty prompt");
	return prompt;
}

export async function runIsolated(args: string[]): Promise<number> {
	const [operation] = args;
	if (args.length !== 1) return refuse("invalid_operation");
	if (process.platform !== "darwin") return refuse("unsupported_platform");
	if (operation === "capabilities") {
		process.stdout.write(`${JSON.stringify(capabilities)}\n`);
		return 0;
	}
	if (operation !== "probe" && operation !== "librarian-once") return refuse("invalid_operation");
	let probeStatus: number = probeExit.bootstrap;
	try {
		const env = process.env;
		if (
			env.OMP_NO_AMBIENT_KEYS !== "1" ||
			!env.HOME ||
			!path.isAbsolute(env.HOME) ||
			[
				"OMP_PROFILE",
				"PI_PROFILE",
				"PI_CONFIG_DIR",
				"PI_CODING_AGENT_DIR",
				"NODE_EXTRA_CA_CERTS",
				"BUN_CONFIG_CA",
				"BUN_CONFIG_CAFILE",
				"NODE_TLS_REJECT_UNAUTHORIZED",
			].some(key => env[key] !== undefined)
		)
			return refuse("unsafe_environment");
		const keys = Object.keys(env);
		if (keys.some(key => key.startsWith("XDG_"))) return refuse("unsafe_environment");
		const account = loginAccount();
		if (!account || path.resolve(env.HOME) === account.homedir) return refuse("unsafe_environment");
		try {
			if (fs.realpathSync.native(env.HOME) !== env.HOME) return refuse("unsafe_environment");
		} catch {
			return refuse("unsafe_environment");
		}
		for (const key of keys) {
			if (key !== "HOME" && key !== "TMPDIR" && key !== "OMP_NO_AMBIENT_KEYS") delete env[key];
		}
		// Even offline, the registry's Codex cache namespace otherwise starts an npm version refresh.
		env.PI_AI_CODEX_CLIENT_VERSION = CODEX_CLIENT_VERSION;
		// Discard diagnostics before loading the provider graph. Only projected frames leave this process.
		const log: typeof Log = require("@oh-my-pi/pi-utils/logger.js");
		log.setLogForwarder({ emit() {}, flush() {} });
		if (operation === "probe") {
			const dispatch: typeof Dispatch = require("./dispatch");
			const probe = dispatch.probeSubscriptions(stage => {
				probeStatus = probeExit[stage];
			});
			const line = `${JSON.stringify(probe)}\n`;
			if (probe.accounts.length > 128 || probe.models.length > 4096 || Buffer.byteLength(line) > 512 * 1024) {
				return refuse("unverified_subscription", probeExit.projection);
			}
			process.stdout.write(line);
		} else {
			const prompt = await readPrompt();
			const loop: typeof Loop = require("./loop");
			await loop.runLibrarian(prompt, AbortSignal.timeout(180_000));
		}
		return 0;
	} catch {
		return operation === "probe" ? refuse("unverified_subscription", probeStatus) : refuse("librarian_refused");
	}
}
