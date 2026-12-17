/**
 * `--oauth-only` / `OMP_OAUTH_ONLY=1` lock on the {@link KeyCascade} itself
 * (Plan 034A Phase 2): every resolve entry point must return no static key
 * however the lock was requested (storage option, env at construction, env set
 * after the storage was built, or a per-call `oauthOnly: false`), and a failed
 * OAuth refresh must surface an auth error rather than fall back to a static key.
 *
 * Static keys are planted everywhere the cascade could find one: stored
 * `api_key` rows (login and plain), the runtime `--api-key` override, a
 * `models.yml` config key, a config fallback key, and provider env vars.
 * Complements `auth-storage-oauth-only.test.ts` (option-only, no refresh
 * failure) and `auth-gateway-oauth-only.test.ts` (gateway wire boundary).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { MissingApiKeyError, OAuthRefreshUnavailableError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { withEnv } from "./helpers";

const PROVIDER = "anthropic";
const STATIC_LOGIN_KEY = "sk-static-login-row";
const STATIC_STORED_KEY = "sk-static-stored-row";
const STATIC_RUNTIME_KEY = "sk-static-runtime-override";
const STATIC_CONFIG_KEY = "sk-static-models-yml";
const STATIC_FALLBACK_KEY = "sk-static-config-fallback";
const STATIC_ENV_KEY = "sk-static-env-anthropic";
const STATIC_SECRETS = [
	STATIC_LOGIN_KEY,
	STATIC_STORED_KEY,
	STATIC_RUNTIME_KEY,
	STATIC_CONFIG_KEY,
	STATIC_FALLBACK_KEY,
	STATIC_ENV_KEY,
];

const OAUTH_ACCESS = "oauth-access-token";

function oauthRow(expires: number) {
	return {
		type: "oauth" as const,
		access: OAUTH_ACCESS,
		refresh: "oauth-refresh-token",
		expires,
		accountId: "acct-1",
		email: "sub@example.com",
	};
}

/** How the lock is requested; every mode must end with the same refusals. */
interface LockMode {
	name: string;
	/** Storage option; `undefined` means the option is omitted. */
	option: boolean | undefined;
	/** `OMP_OAUTH_ONLY` while the storage is constructed. */
	envAtBuild: string | undefined;
	/** `OMP_OAUTH_ONLY` while the storage is exercised. */
	envAtUse: string | undefined;
}

const LOCK_MODES: LockMode[] = [
	{ name: "storage option", option: true, envAtBuild: undefined, envAtUse: undefined },
	{ name: "OMP_OAUTH_ONLY=1 at construction, no option", option: undefined, envAtBuild: "1", envAtUse: "1" },
	{
		name: "OMP_OAUTH_ONLY=1 set after an unlocked storage was built",
		option: false,
		envAtBuild: undefined,
		envAtUse: "1",
	},
];

describe("KeyCascade --oauth-only lock", () => {
	let dir = "";
	let store: AuthCredentialStore;
	let storage: AuthStorage | undefined;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-oauth-only-cascade-"));
		store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		store.close();
		storage = undefined;
		await fs.rm(dir, { recursive: true, force: true });
	});

	/** Plant every static key source the cascade knows, plus optional OAuth rows. */
	async function plant(target: AuthStorage, oauth: ReturnType<typeof oauthRow>[]): Promise<void> {
		await target.credentials.set(PROVIDER, [
			{ type: "api_key", key: STATIC_LOGIN_KEY, source: "login" },
			{ type: "api_key", key: STATIC_STORED_KEY },
			...oauth,
		]);
		target.keys.setRuntime(PROVIDER, STATIC_RUNTIME_KEY);
		target.keys.setConfig(PROVIDER, STATIC_CONFIG_KEY);
	}

	/** Run `body` with a storage locked as `mode` describes and every static key planted. */
	async function withLockedStorage(
		mode: LockMode,
		oauth: ReturnType<typeof oauthRow>[],
		body: (target: AuthStorage) => Promise<void>,
	): Promise<void> {
		await withEnv(
			{ ANTHROPIC_API_KEY: STATIC_ENV_KEY, ANTHROPIC_OAUTH_TOKEN: undefined, OMP_OAUTH_ONLY: mode.envAtBuild },
			async () => {
				storage = new AuthStorage(store, {
					...(mode.option === undefined ? {} : { oauthOnly: mode.option }),
					copilotBillingProbe: false,
					// Real refresh rejects here; tests that need it mock getOAuthApiKey.
				});
				await plant(storage, oauth);
				await withEnv({ OMP_OAUTH_ONLY: mode.envAtUse }, () => body(storage!));
			},
		);
	}

	/** Collect every string a resolve entry point can hand back, to scan for static secrets. */
	async function resolveEverything(target: AuthStorage): Promise<string[]> {
		const seen: string[] = [];
		const record = (value: string | undefined) => {
			if (value !== undefined) seen.push(value);
		};
		const attempt = async (fn: () => Promise<string | undefined>) => {
			try {
				record(await fn());
			} catch {
				// An auth error is the expected refusal; only returned keys matter here.
			}
		};
		const keys = target.keys;
		await attempt(() => keys.get(PROVIDER));
		await attempt(() => keys.get(PROVIDER, "sess"));
		await attempt(() => keys.get(PROVIDER, "sess", { oauthOnly: false }));
		await attempt(async () => (await keys.getWithCredential(PROVIDER, "sess"))?.apiKey);
		await attempt(async () => (await keys.getWithCredential(PROVIDER, "sess", { oauthOnly: false }))?.apiKey);
		await attempt(() => keys.peek(PROVIDER));
		await attempt(() => keys.peek(PROVIDER, { oauthOnly: false }));
		await attempt(async () => {
			const resolved = await keys.resolver(PROVIDER)({ lastChance: false, error: undefined });
			return typeof resolved === "string" ? resolved : resolved?.apiKey;
		});
		const source = keys.source(PROVIDER);
		const aliasSource = keys.source(PROVIDER, { env: "aliases" });
		const description = keys.describe(PROVIDER);
		seen.push(JSON.stringify({ source, aliasSource, description, keyless: keys.keyless(PROVIDER) }));
		return seen;
	}

	function expectNoStaticSecret(seen: string[]): void {
		for (const value of seen) {
			for (const secret of STATIC_SECRETS) expect(value).not.toContain(secret);
		}
	}

	describe.each(LOCK_MODES)("$name", mode => {
		it("returns no static key when no OAuth credential exists", async () => {
			await withLockedStorage(mode, [], async target => {
				expect(target.keys.oauthOnly).toBe(true);
				await expect(target.keys.get(PROVIDER, "sess")).rejects.toThrow(/--oauth-only/);
				await expect(target.keys.getWithCredential(PROVIDER, "sess")).rejects.toThrow(/--oauth-only/);
				// A per-call `oauthOnly: false` cannot lift the lock.
				await expect(target.keys.get(PROVIDER, "sess", { oauthOnly: false })).rejects.toThrow(/--oauth-only/);
				expect(await target.keys.peek(PROVIDER)).toBeUndefined();
				expect(await target.keys.peek(PROVIDER, { oauthOnly: false })).toBeUndefined();
				expect(target.keys.source(PROVIDER)).toBeUndefined();
				expect(target.keys.describe(PROVIDER)).toBeUndefined();
				expectNoStaticSecret(await resolveEverything(target));
			});
		});

		it("serves only the OAuth credential when static keys sit beside it", async () => {
			await withLockedStorage(mode, [oauthRow(Date.now() + 60 * 60_000)], async target => {
				expect(await target.keys.get(PROVIDER, "sess")).toBe(OAUTH_ACCESS);
				expect((await target.keys.getWithCredential(PROVIDER, "sess", { oauthOnly: false }))?.apiKey).toBe(
					OAUTH_ACCESS,
				);
				expect(await target.keys.peek(PROVIDER, { oauthOnly: false })).toBe(OAUTH_ACCESS);
				expect(target.keys.source(PROVIDER)).toEqual({ kind: "oauth", concrete: true });
			});
		});

		it("surfaces an auth error, never a static key, when the OAuth refresh fails", async () => {
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockRejectedValue(new Error("refresh endpoint unreachable"));
			await withLockedStorage(mode, [oauthRow(Date.now() - 60_000)], async target => {
				// Each path either refuses with an auth error or finds no key; none returns a secret.
				const calls: Array<() => Promise<unknown>> = [
					() => target.keys.getWithCredential(PROVIDER, "sess"),
					() => target.keys.getWithCredential(PROVIDER, "sess", { oauthOnly: false }),
					() => target.keys.get(PROVIDER, "sess"),
					() => target.keys.get(PROVIDER, "sess", { oauthOnly: false }),
					async () => target.keys.resolver(PROVIDER)({ lastChance: false, error: undefined }),
				];
				for (const call of calls) {
					const outcome = await call().then(
						value => ({ value }),
						(error: unknown) => ({ error }),
					);
					if ("error" in outcome) {
						expect(
							outcome.error instanceof OAuthRefreshUnavailableError ||
								outcome.error instanceof MissingApiKeyError,
						).toBe(true);
					} else {
						expectNoStaticSecret([JSON.stringify(outcome.value) ?? ""]);
					}
				}
				expectNoStaticSecret(await resolveEverything(target));
			});
		});

		it("refuses a config fallback key and the env var even with OAuth missing", async () => {
			await withLockedStorage(mode, [], async target => {
				target.keys.setConfig(PROVIDER, STATIC_FALLBACK_KEY, { fallback: true });
				await expect(target.keys.get(PROVIDER)).rejects.toThrow(/--oauth-only/);
				expect(await target.keys.peek(PROVIDER)).toBeUndefined();
				expectNoStaticSecret(await resolveEverything(target));
			});
		});
	});
});
