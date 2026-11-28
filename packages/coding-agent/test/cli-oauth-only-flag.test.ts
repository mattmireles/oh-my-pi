import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { isPrepaintSafeArgv } from "../src/cli";
import { parseArgs } from "../src/cli/args";
import { restartArgv, VALUELESS_FLAGS } from "../src/cli/flag-tables";
import { CliUsageError } from "../src/cli/usage-error";
import { ModelRegistry } from "../src/config/model-registry";
import { removeWithRetries } from "../../utils/src/temp";

async function withEnv(overrides: Record<string, string | undefined>, run: () => Promise<void> | void): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		previous.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
		} else {
			process.env[key] = value;
			Bun.env[key] = value;
		}
	}
	try {
		await run();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) {
				delete process.env[key];
				delete Bun.env[key];
			} else {
				process.env[key] = value;
				Bun.env[key] = value;
			}
		}
	}
}

describe("--oauth-only CLI flag parsing", () => {
	test("parses --oauth-only as a valueless boolean flag without consuming positionals or --profile", () => {
		expect(VALUELESS_FLAGS.has("--oauth-only")).toBe(true);
		expect(isPrepaintSafeArgv(["--oauth-only"])).toBe(true);

		const parsed = parseArgs(["--oauth-only", "--profile", "work", "summarize repo"]);
		expect(parsed.oauthOnly).toBe(true);
		expect(parsed.profile).toBe("work");
		expect(parsed.messages).toEqual(["summarize repo"]);
		expect(parsed.unrecognizedFlags).toEqual([]);
	});

	test("rejects combining --oauth-only with --api-key", () => {
		expect(() => parseArgs(["--oauth-only", "--api-key", "sk-ant-secret", "--model", "opus"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--oauth-only", "--api-key", "sk-ant-secret", "--model", "opus"])).toThrow(
			/--oauth-only/,
		);
	});

	test("preserves --oauth-only across restartArgv relaunches", () => {
		expect(restartArgv(["--oauth-only", "--model", "opus", "hello"], "sid-1")).toEqual([
			"--oauth-only",
			"--model",
			"opus",
			"--restore",
			"sid-1",
		]);
	});
});

describe("ModelRegistry --oauth-only enforcement", () => {
	let tempDir = "";
	let modelsPath = "";
	let store: SqliteAuthCredentialStore | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-oauth-only-registry-"));
		modelsPath = path.join(tempDir, "models.yml");
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  anthropic:",
				"    apiKey: sk-ant-models-yml-static",
				"    authHeader: true",
				"    headers:",
				"      Authorization: Bearer sk-ant-static-header",
				"      x-api-key: sk-ant-x-api-key-header",
				"      X-Trace-Tag: keep-me",
				"  local-keyless:",
				"    baseUrl: http://127.0.0.1:11434/v1",
				"    api: openai-completions",
				"    auth: none",
				"    models:",
				"      - id: local-llama",
			].join("\n"),
		);
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	});

	afterEach(async () => {
		store?.close();
		store = null;
		if (tempDir) {
			await removeWithRetries(tempDir);
			tempDir = "";
		}
	});

	test("refuses env API key, stored api_key, models.yml apiKey/authHeader/headers, and keyless providers when no OAuth credential exists", async () => {
		await withEnv({ ANTHROPIC_API_KEY: "sk-ant-env-key", OMP_OAUTH_ONLY: undefined }, async () => {
			if (!store) throw new Error("test setup failed");
			const authStorage = new AuthStorage(store, { oauthOnly: true, copilotBillingProbe: false });
			await authStorage.credentials.set("anthropic", [
				{ type: "api_key", key: "sk-ant-stored-api-key", source: "login" },
			]);
			const registry = new ModelRegistry(authStorage, modelsPath);

			const anthropicModel = registry.getProviderModels("anthropic")[0];
			const keylessModel = registry.find("local-keyless", "local-llama");
			expect(anthropicModel).toBeDefined();
			expect(keylessModel).toBeDefined();

			expect(registry.oauthOnly).toBe(true);
			expect(registry.hasConfiguredAuth(anthropicModel!)).toBe(false);
			expect(registry.hasConcreteAuth("anthropic")).toBe(false);
			expect(registry.hasConfiguredAuth(keylessModel!)).toBe(false);
			expect(registry.getAvailable().some(m => m.provider === "anthropic" || m.provider === "local-keyless")).toBe(
				false,
			);

			await expect(registry.getApiKey(anthropicModel!)).rejects.toThrow(MissingApiKeyError);
			await expect(registry.getApiKey(anthropicModel!)).rejects.toThrow(/--oauth-only/);
			await expect(registry.getApiKeyForProvider("anthropic")).rejects.toThrow(/--oauth-only/);
			await expect(resolveApiKeyOnce(registry.resolver(anthropicModel!))).rejects.toThrow(/--oauth-only/);
			await expect(registry.getApiKey(keylessModel!)).rejects.toThrow(/--oauth-only/);

			const authResult = await registry.getApiKeyAndHeaders(anthropicModel!);
			expect(authResult.ok).toBe(false);
			if (!authResult.ok) expect(authResult.error).toContain("--oauth-only");

			// Static credential headers from models.yml are stripped; non-credential headers survive.
			expect(await registry.getProviderHeaders("anthropic")).toEqual({ "X-Trace-Tag": "keep-me" });
			expect(await registry.resolveModelHeaders(anthropicModel!)).toEqual({ "X-Trace-Tag": "keep-me" });
		});
	});

	test("selects ONLY the OAuth credential when env API key, stored api_key, and models.yml apiKey are also present", async () => {
		await withEnv({ ANTHROPIC_API_KEY: "sk-ant-env-key", OMP_OAUTH_ONLY: undefined }, async () => {
			if (!store) throw new Error("test setup failed");
			const authStorage = new AuthStorage(store, { oauthOnly: true, copilotBillingProbe: false });
			await authStorage.credentials.set("anthropic", [
				{ type: "api_key", key: "sk-ant-stored-api-key", source: "login" },
				{
					type: "oauth",
					access: "oauth-token-verified",
					refresh: "oauth-refresh-verified",
					expires: Date.now() + 60 * 60_000,
					accountId: "acct-verified",
					email: "verified@example.com",
				},
			]);
			const registry = new ModelRegistry(authStorage, modelsPath);
			const anthropicModel = registry.getProviderModels("anthropic")[0];
			expect(anthropicModel).toBeDefined();

			expect(registry.hasConfiguredAuth(anthropicModel!)).toBe(true);
			expect(registry.hasConcreteAuth("anthropic")).toBe(true);
			expect(await registry.getApiKey(anthropicModel!)).toBe("oauth-token-verified");
			expect(await registry.getApiKeyForProvider("anthropic")).toBe("oauth-token-verified");
			expect(await resolveApiKeyOnce(registry.resolver(anthropicModel!))).toBe("oauth-token-verified");

			// models.yml authHeader/Authorization must NOT overwrite or leak the static apiKey in headers.
			const headers = await registry.resolveModelHeaders(anthropicModel!);
			expect(headers).toEqual({ "X-Trace-Tag": "keep-me" });
		});
	});
});
