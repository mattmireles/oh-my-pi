/**
 * The ambient-key lock (`OMP_NO_AMBIENT_KEYS=1`): no credential from the environment, `.env` files or
 * cloud SDK profiles reaches a request, through an OAuth refresh failure as well, while every key the
 * user deliberately gave (`models.yml`, `omp login`, `--api-key`) keeps working.
 *
 * Each refusal is paired with the same setup unlocked, so a test cannot pass because the planted key
 * was never on the path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker/discover";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { resolveAnthropicCustomHeadersForBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import { resolveDirectAnthropicBaseUrl } from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { complete } from "@oh-my-pi/pi-ai/stream";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isAmbientKeyLockEnv } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const AMBIENT_ANTHROPIC = "sk-ant-ambient-env";
const AMBIENT_OPENAI = "sk-openai-ambient-env";
const LOCK_ON = { OMP_NO_AMBIENT_KEYS: "1" };
const LOCK_OFF = { OMP_NO_AMBIENT_KEYS: undefined };

function expiredOAuthRow() {
	return {
		type: "oauth" as const,
		access: "oauth-access-expired",
		refresh: "oauth-refresh-token",
		expires: Date.now() - 60_000,
		accountId: "acct-1",
		email: "sub@example.com",
	};
}

describe("ambient-key lock: credential cascade", () => {
	let dir = "";
	let store: AuthCredentialStore;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-ambient-lock-"));
		store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		store.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	function newStorage(): AuthStorage {
		return new AuthStorage(store, { copilotBillingProbe: false });
	}

	/** Every bearer a request path can resolve for `provider`; refusals contribute nothing. */
	async function resolvedBearers(storage: AuthStorage, provider: string): Promise<string[]> {
		const seen: string[] = [];
		const attempts: Array<() => Promise<string | undefined>> = [
			() => storage.keys.get(provider, "sess"),
			async () => (await storage.keys.getWithCredential(provider, "sess"))?.apiKey,
			() => storage.keys.peek(provider),
			async () => {
				const resolved = await storage.keys.resolver(provider)({ lastChance: false, error: undefined });
				return typeof resolved === "string" ? resolved : resolved?.apiKey;
			},
		];
		for (const attempt of attempts) {
			const value = await attempt().catch(() => undefined);
			if (value !== undefined) seen.push(value);
		}
		return seen;
	}

	it("reads the lock from the environment on every call", async () => {
		await withEnv({ ...LOCK_ON, ANTHROPIC_API_KEY: AMBIENT_ANTHROPIC }, () => {
			expect(isAmbientKeyLockEnv()).toBe(true);
			expect(getEnvApiKey("anthropic")).toBeUndefined();
		});
		await withEnv({ ...LOCK_OFF, ANTHROPIC_API_KEY: AMBIENT_ANTHROPIC }, () => {
			expect(isAmbientKeyLockEnv()).toBe(false);
			expect(getEnvApiKey("anthropic")).toBe(AMBIENT_ANTHROPIC);
		});
	});

	it("never falls back to an env key when the OAuth refresh fails", async () => {
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockRejectedValue(new Error("refresh endpoint unreachable"));
		await withEnv(
			{ ...LOCK_OFF, ANTHROPIC_API_KEY: AMBIENT_ANTHROPIC, ANTHROPIC_OAUTH_TOKEN: undefined },
			async () => {
				const storage = newStorage();
				await storage.credentials.set("anthropic", [expiredOAuthRow()]);
				// Unlocked, the refresh failure falls through to the env key: the path is live.
				expect(await resolvedBearers(storage, "anthropic")).toContain(AMBIENT_ANTHROPIC);
				await withEnv(LOCK_ON, async () => {
					expect(await resolvedBearers(storage, "anthropic")).not.toContain(AMBIENT_ANTHROPIC);
					expect(storage.keys.source("anthropic")?.kind).not.toBe("env");
				});
			},
		);
	});

	it("keeps a models.yml key, including one it names by environment variable", async () => {
		await withEnv(
			{ ...LOCK_ON, ANTHROPIC_API_KEY: AMBIENT_ANTHROPIC, BORG_DELIBERATE_KEY: "sk-deliberate" },
			async () => {
				const storage = newStorage();
				storage.keys.setConfig("anthropic", "BORG_DELIBERATE_KEY");
				expect(await storage.keys.get("anthropic", "sess")).toBe("sk-deliberate");
			},
		);
	});

	it("ignores an auth broker named by the environment", async () => {
		const env = { OMP_AUTH_BROKER_URL: "http://127.0.0.1:9", OMP_AUTH_BROKER_TOKEN: "broker-token" };
		const source = { persistedSettings: {} };
		await withEnv({ ...LOCK_OFF, ...env }, async () => {
			expect((await resolveAuthBrokerConfig(source))?.url).toBe(env.OMP_AUTH_BROKER_URL);
		});
		await withEnv({ ...LOCK_ON, ...env }, async () => {
			expect(await resolveAuthBrokerConfig(source)).toBeNull();
		});
	});

	it("keeps stored keys and a runtime --api-key", async () => {
		await withEnv({ ...LOCK_ON, OPENAI_API_KEY: AMBIENT_OPENAI }, async () => {
			const storage = newStorage();
			await storage.credentials.set("openai", [{ type: "api_key", key: "sk-openai-stored" }]);
			expect(await storage.keys.get("openai", "sess-a")).toBe("sk-openai-stored");
			await storage.credentials.set("openai", [{ type: "api_key", key: "sk-openai-login", source: "login" }]);
			expect(await storage.keys.get("openai", "sess-b")).toBe("sk-openai-login");
			storage.keys.setRuntime("openai", "sk-openai-runtime");
			expect(await storage.keys.get("openai", "sess-c")).toBe("sk-openai-runtime");
		});
	});
});

describe("ambient-key lock: request dispatch", () => {
	const model: Model<"openai-responses"> = buildModel({
		api: "openai-responses",
		name: "GPT Test",
		id: "gpt-test",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		contextWindow: 8192,
		maxTokens: 2048,
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Bearers that reached the wire; every request is answered with a 401 so nothing streams. */
	function captureBearers(): string[] {
		const bearers: string[] = [];
		const fake = async (_input: unknown, init?: RequestInit) => {
			bearers.push(new Headers(init?.headers).get("authorization") ?? "");
			return new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 });
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(fake as typeof fetch);
		return bearers;
	}

	it("sends a keyless request with no ambient key, and no request at all", async () => {
		await withEnv({ ...LOCK_OFF, OPENAI_API_KEY: AMBIENT_OPENAI }, async () => {
			const bearers = captureBearers();
			await complete(model, context).catch(() => undefined);
			// Unlocked, the stream layer picks the env key up by itself.
			expect(bearers.join(" ")).toContain(AMBIENT_OPENAI);
		});
		vi.restoreAllMocks();
		await withEnv({ ...LOCK_ON, OPENAI_API_KEY: AMBIENT_OPENAI }, async () => {
			const bearers = captureBearers();
			const message = await complete(model, context).catch((error: unknown) => error);
			expect(bearers).toEqual([]);
			expect(JSON.stringify(message, Object.getOwnPropertyNames(message ?? {}))).toContain("OMP_NO_AMBIENT_KEYS");
		});
	});

	it("refuses a cloud SDK route even with a key", async () => {
		const mantle = buildModel({
			...model,
			provider: "bedrock-mantle",
			baseUrl: "https://bedrock-mantle.us-east-1.api.aws/v1",
		});
		const failure = async () => {
			const error = await complete(mantle, context, { apiKey: "sk-deliberate" }).catch((caught: unknown) => caught);
			return JSON.stringify(error, Object.getOwnPropertyNames(error ?? {}));
		};
		captureBearers();
		await withEnv(LOCK_OFF, async () => {
			expect(await failure()).not.toContain("OMP_NO_AMBIENT_KEYS");
		});
		vi.restoreAllMocks();
		const bearers = captureBearers();
		await withEnv(LOCK_ON, async () => {
			expect(await failure()).toContain("OMP_NO_AMBIENT_KEYS");
		});
		expect(bearers).toEqual([]);
	});

	it("keeps Anthropic requests off an env-named gateway and its env auth header", async () => {
		const claude = buildModel({
			...model,
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		});
		const env = { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_CUSTOM_HEADERS: "x-gateway-key: PLANTED" };
		await withEnv({ ...LOCK_OFF, ...env }, () => {
			expect(resolveDirectAnthropicBaseUrl(claude)).toBe("https://gateway.example");
			expect(resolveAnthropicCustomHeadersForBaseUrl("https://gateway.example")).toEqual({
				"x-gateway-key": "PLANTED",
			});
		});
		await withEnv({ ...LOCK_ON, ...env }, () => {
			expect(resolveDirectAnthropicBaseUrl(claude)).toBe("https://api.anthropic.com");
			expect(resolveAnthropicCustomHeadersForBaseUrl("https://gateway.example")).toBeUndefined();
		});
	});

	it("sends the key its caller resolved", async () => {
		await withEnv({ ...LOCK_ON, OPENAI_API_KEY: AMBIENT_OPENAI }, async () => {
			const bearers = captureBearers();
			await complete(model, context, { apiKey: "sk-deliberate" }).catch(() => undefined);
			expect(bearers.length).toBeGreaterThan(0);
			expect(bearers.every(bearer => bearer === "Bearer sk-deliberate")).toBe(true);
		});
	});
});

describe("ambient-key lock: .env files", () => {
	it("loads no .env file into the environment", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-ambient-dotenv-"));
		try {
			const home = path.join(root, "home");
			const project = path.join(root, "project");
			await fs.mkdir(home, { recursive: true });
			await fs.mkdir(project, { recursive: true });
			await Bun.write(path.join(home, ".env"), "PLANTED_HOME_KEY=from-home\n");
			await Bun.write(path.join(project, ".env"), "PLANTED_PROJECT_KEY=from-project\n");
			const utils = path.resolve(import.meta.dir, "../../utils/src/index.ts");
			const script = `await import(${JSON.stringify(utils)}); console.log(JSON.stringify([Bun.env.PLANTED_HOME_KEY ?? null, Bun.env.PLANTED_PROJECT_KEY ?? null]));`;
			const loaded = async (lock: string | undefined) => {
				const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home };
				if (lock) env.OMP_NO_AMBIENT_KEYS = lock;
				const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
					cwd: project,
					env,
					stdout: "pipe",
				});
				const out = await new Response(child.stdout).text();
				await child.exited;
				return JSON.parse(out.trim().split("\n").at(-1) ?? "null");
			};
			expect(await loaded(undefined)).toEqual(["from-home", "from-project"]);
			expect(await loaded("1")).toEqual([null, null]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
