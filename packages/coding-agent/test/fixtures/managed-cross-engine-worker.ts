/** Exercise the normal CLI and RPC entry with one deterministic, loopback-only subscription inventory. */
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { parseArgs } from "../../src/cli/args";
import { runRootCommand } from "../../src/main";
import { createAgentSession } from "../../src/sdk";
import { AuthStorage } from "../../src/session/auth-storage";
import { asGlobalFetch } from "../helpers/fetch-mock";

const [endpoint, ...args] = process.argv.slice(2);
const keyOnly = args[0] === "--fixture-key-only";
if (keyOnly) args.shift();
/** The vision-capable variant, for children that receive images. */
const vision = args[0] === "--fixture-vision";
if (vision) args.shift();
if (!endpoint || new URL(endpoint).hostname !== "127.0.0.1") throw new Error("Expected an isolated test endpoint.");
const baseUrl = new URL(endpoint).origin;
const nativeFetch = globalThis.fetch;
globalThis.fetch = asGlobalFetch(async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.origin !== baseUrl) throw new Error("Non-loopback request refused.");
	return nativeFetch(input, init);
});

const model = buildModel({
	id: keyOnly ? "deepseek-4.1-flash" : "claude-sonnet-5-5",
	name: keyOnly ? "DeepSeek V4.1 Flash" : "Claude Sonnet 5.5",
	provider: keyOnly ? "lunaroute" : "anthropic",
	api: "anthropic-messages",
	baseUrl,
	input: vision ? ["text", "image"] : ["text"],
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium] },
	contextWindow: 128000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const auth = await AuthStorage.create(":memory:", { usagePoolKeyPath: path.join(process.cwd(), "pool.key") });
if (keyOnly) auth.keys.setRuntime(model.provider, "loopback-only");
else await auth.credentials.set(model.provider, [{
	type: "oauth",
	access: "loopback-only",
	refresh: "unused",
	expires: Date.now() + 3_600_000,
	accountId: "scratch",
	email: "scratch@example.test",
}]);

await runRootCommand(parseArgs(args), args, {
	discoverAuthStorage: async () => auth,
	createAgentSession: options => {
		if (!options?.modelRegistry) throw new Error("Missing worker inventory.");
		// Limit only discovery. Native approvals, credential/pool resolution, HTTP, journals,
		// settlement and the packaged policy command are all the product implementations.
		Object.assign(options.modelRegistry, {
			getAvailable: () => [model],
			getAll: () => [model],
			find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
		});
		return createAgentSession(options);
	},
});
