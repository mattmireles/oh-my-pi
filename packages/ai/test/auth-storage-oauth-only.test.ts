import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";

describe("AuthStorage oauthOnly (--oauth-only / OMP_OAUTH_ONLY)", () => {
	let tempDir = "";
	let store: AuthCredentialStore | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-oauth-only-"));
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

	test("refuses env key, stored api_key, config apiKey, and runtime override when no OAuth credential exists", async () => {
		await withEnv(
			{
				ANTHROPIC_API_KEY: "sk-ant-env-secret",
				ANTHROPIC_OAUTH_TOKEN: "env-oauth-token-must-not-be-used",
				OMP_OAUTH_ONLY: undefined,
			},
			async () => {
				if (!store) throw new Error("test setup failed");
				const authStorage = new AuthStorage(store, { oauthOnly: true, copilotBillingProbe: false });
				await authStorage.credentials.set("anthropic", [
					{ type: "api_key", key: "sk-ant-stored-login", source: "login" },
					{ type: "api_key", key: "sk-ant-stored-static" },
				]);
				authStorage.keys.setConfig("anthropic", "sk-ant-models-yml");
				authStorage.keys.setRuntime("anthropic", "sk-ant-runtime-cli");

				expect(authStorage.keys.oauthOnly).toBe(true);
				expect(authStorage.keys.source("anthropic")).toBeUndefined();
				expect(authStorage.keys.source("anthropic", { env: "aliases" })).toBeUndefined();
				expect(authStorage.keys.describe("anthropic")).toBeUndefined();
				expect(await authStorage.keys.peek("anthropic")).toBeUndefined();

				await expect(authStorage.keys.get("anthropic")).rejects.toThrow(MissingApiKeyError);
				await expect(authStorage.keys.get("anthropic")).rejects.toThrow(/--oauth-only/);
				await expect(authStorage.keys.getWithCredential("anthropic")).rejects.toThrow(/--oauth-only/);
				const resolver = authStorage.keys.resolver("anthropic");
				await expect(resolver({ lastChance: false, error: undefined })).rejects.toThrow(/--oauth-only/);
			},
		);
	});

	test("selects ONLY the stored OAuth credential when env, stored api_key, config, and runtime overrides also exist", async () => {
		await withEnv(
			{
				ANTHROPIC_API_KEY: "sk-ant-env-secret",
				ANTHROPIC_OAUTH_TOKEN: undefined,
				OMP_OAUTH_ONLY: undefined,
			},
			async () => {
				if (!store) throw new Error("test setup failed");
				const authStorage = new AuthStorage(store, { oauthOnly: true, copilotBillingProbe: false });
				await authStorage.credentials.set("anthropic", [
					{ type: "api_key", key: "sk-ant-stored-login", source: "login" },
					{
						type: "oauth",
						access: "oauth-subscription-token",
						refresh: "oauth-refresh-token",
						expires: Date.now() + 60 * 60_000,
						accountId: "acct-sub-1",
						email: "sub1@example.com",
					},
				]);
				authStorage.keys.setConfig("anthropic", "sk-ant-models-yml");
				authStorage.keys.setRuntime("anthropic", "sk-ant-runtime-cli");

				expect(authStorage.keys.source("anthropic")).toEqual({ kind: "oauth", concrete: true });
				expect(await authStorage.keys.peek("anthropic")).toBe("oauth-subscription-token");
				expect(await authStorage.keys.get("anthropic", "sess-1")).toBe("oauth-subscription-token");

				const resolved = await authStorage.keys.getWithCredential("anthropic", "sess-1");
				expect(resolved?.apiKey).toBe("oauth-subscription-token");
				expect(resolved?.oauthAccess).toBe("oauth-subscription-token");
				expect(resolved?.oauthIdentity?.accountId).toBe("acct-sub-1");
				expect(authStorage.oauth.identity("anthropic", "sess-1")?.accountId).toBe("acct-sub-1");
				expect(authStorage.keys.describe("anthropic", "sess-1")).toContain("oauth");
			},
		);
	});

	test("preserves multi-account OAuth pooling and rotation without falling back to API keys", async () => {
		await withEnv(
			{
				ANTHROPIC_API_KEY: "sk-ant-env-secret",
				OMP_OAUTH_ONLY: undefined,
			},
			async () => {
				if (!store) throw new Error("test setup failed");
				const authStorage = new AuthStorage(store, {
					oauthOnly: true,
					copilotBillingProbe: false,
					rankingStrategyResolver: () => undefined,
					usageProviderResolver: () => undefined,
				});
				await authStorage.credentials.set("anthropic", [
					{ type: "api_key", key: "sk-ant-stored-key", source: "login" },
					{
						type: "oauth",
						access: "oauth-acct-a",
						refresh: "refresh-a",
						expires: Date.now() + 60 * 60_000,
						accountId: "acct-a",
						email: "a@example.com",
					},
					{
						type: "oauth",
						access: "oauth-acct-b",
						refresh: "refresh-b",
						expires: Date.now() + 60 * 60_000,
						accountId: "acct-b",
						email: "b@example.com",
					},
				]);
				authStorage.keys.setConfig("anthropic", "sk-ant-models-yml");

				const first = await authStorage.keys.getWithCredential("anthropic", "sess-pool");
				expect(first?.apiKey === "oauth-acct-a" || first?.apiKey === "oauth-acct-b").toBe(true);
				const firstKey = first!.apiKey;
				const expectedSecond = firstKey === "oauth-acct-a" ? "oauth-acct-b" : "oauth-acct-a";

				const rotated = await authStorage.limits.rotate("anthropic", "sess-pool", {
					error: new Error("429 rate_limit_error"),
					apiKey: firstKey,
					credentialId: first?.credentialId,
				});
				expect(rotated.switched).toBe(true);

				const second = await authStorage.keys.getWithCredential("anthropic", "sess-pool");
				expect(second?.apiKey).toBe(expectedSecond);
			},
		);
	});

	test("OMP_OAUTH_ONLY=1 disables getEnvApiKey and defaults AuthStorage to oauthOnly", async () => {
		await withEnv(
			{
				ANTHROPIC_API_KEY: "sk-ant-env-secret",
				OPENAI_API_KEY: "sk-openai-env-secret",
				OMP_OAUTH_ONLY: "1",
			},
			async () => {
				if (!store) throw new Error("test setup failed");
				expect(getEnvApiKey("anthropic")).toBeUndefined();
				expect(getEnvApiKey("openai")).toBeUndefined();

				const authStorage = new AuthStorage(store, { copilotBillingProbe: false });
				expect(authStorage.keys.oauthOnly).toBe(true);
				await expect(authStorage.keys.get("anthropic")).rejects.toThrow(/--oauth-only/);
			},
		);
	});
});
