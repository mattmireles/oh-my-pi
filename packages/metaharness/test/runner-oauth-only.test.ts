/**
 * `metaharness harbor --oauth-only` (default when the host has OMP_OAUTH_ONLY=1):
 * Harbor and the task containers it starts must never receive a host provider
 * API key, and every benchmark model must route through the auth-gateway.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildHarborEnv, collectForwardEnv, parseArgs } from "../src/runner";

const HOST_KEYS = {
	ANTHROPIC_API_KEY: "sk-host-anthropic",
	OPENAI_API_KEY: "sk-host-openai",
	GEMINI_API_KEY: "sk-host-gemini",
	OPENROUTER_API_KEY: "sk-host-openrouter",
	ANTHROPIC_OAUTH_TOKEN: "host-raw-oauth-token",
	PI_OPENAI_API_KEY: "sk-host-pi-prefixed",
};
const VENDOR_MODELS = [
	"anthropic/claude-opus-5-5",
	"openai-codex/gpt-5.6-sol",
	"antigravity-cli/claude-opus-5-5",
	"cursor/claude-4.5-opus-high",
];
const MODEL_ARGS = VENDOR_MODELS.flatMap(model => ["--model", model]);

describe("metaharness runner --oauth-only", () => {
	const saved = new Map<string, string | undefined>();

	function setEnv(vars: Record<string, string | undefined>): void {
		for (const [key, value] of Object.entries(vars)) {
			if (!saved.has(key)) saved.set(key, process.env[key]);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}

	beforeEach(() => setEnv({ ...HOST_KEYS, OMP_OAUTH_ONLY: undefined, PI_BENCH_DIALECT: "x" }));

	afterEach(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		saved.clear();
	});

	function leakedSecrets(env: Record<string, string>): string[] {
		const wire = JSON.stringify(env);
		return Object.values(HOST_KEYS).filter(secret => wire.includes(secret));
	}

	it("strips every host provider key from Harbor's env and the container forward env", () => {
		const cfg = parseArgs(["--oauth-only", ...MODEL_ARGS]);
		const env = buildHarborEnv(cfg, "/tmp/models.yml", null, "test");
		expect(leakedSecrets(env)).toEqual([]);
		// Host PI_* values reach the container only when explicitly forwarded; PI_*_API_KEY cannot be.
		const forwarded = collectForwardEnv(parseArgs(["--oauth-only", "--env", "PI_BENCH_DIALECT", ...MODEL_ARGS]));
		expect(forwarded.PI_BENCH_DIALECT).toBe("x");
		expect(forwarded.PI_OPENAI_API_KEY).toBeUndefined();
		// All four vendor routes go through the gateway.
		expect(env.OMP_BENCH_GATEWAY).toBe("1");
		expect(new Set(env.OMP_BENCH_GATEWAY_PROVIDERS?.split(","))).toEqual(
			new Set(["anthropic", "openai-codex", "antigravity-cli", "cursor"]),
		);
	});

	it("strips keys for non-managed Harbor agents too, which read them straight from env", () => {
		const cfg = parseArgs(["--oauth-only", "--agent", "claude-code", ...MODEL_ARGS]);
		expect(leakedSecrets(buildHarborEnv(cfg, "", null, "test"))).toEqual([]);
	});

	it("turns on from host OMP_OAUTH_ONLY=1 without the flag", () => {
		setEnv({ OMP_OAUTH_ONLY: "1" });
		const cfg = parseArgs(MODEL_ARGS);
		expect(cfg.oauthOnly).toBe(true);
		expect(leakedSecrets(buildHarborEnv(cfg, "/tmp/models.yml", null, "test"))).toEqual([]);
	});

	it("leaves host keys in place when OAuth-only is off (the flag is what removes them)", () => {
		const cfg = parseArgs(MODEL_ARGS);
		expect(buildHarborEnv(cfg, "/tmp/models.yml", null, "test").ANTHROPIC_API_KEY).toBe(HOST_KEYS.ANTHROPIC_API_KEY);
	});

	it("refuses every config that could authenticate outside the gateway", () => {
		expect(() => parseArgs(["--oauth-only", "--no-gateway", ...MODEL_ARGS])).toThrow(/--no-gateway/);
		// A model whose provider is not gateway-routed would need an in-container key.
		expect(() => parseArgs(["--oauth-only", ...MODEL_ARGS, "--providers", "anthropic"])).toThrow(
			/openai-codex, antigravity-cli, cursor not routed/,
		);
		expect(() => parseArgs(["--oauth-only", ...MODEL_ARGS, "--env", "ANTHROPIC_API_KEY"])).toThrow(
			/ANTHROPIC_API_KEY/,
		);
		expect(() => parseArgs(["--oauth-only", ...MODEL_ARGS, "--env", "OPENROUTER_API_KEY=sk-inline"])).toThrow(
			/OPENROUTER_API_KEY/,
		);
	});
});
