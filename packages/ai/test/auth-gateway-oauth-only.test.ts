/**
 * Outbound credential boundary of an OAuth-only auth-gateway
 * (`omp auth-gateway serve --oauth-only` / `OMP_OAUTH_ONLY=1`).
 *
 * Every upstream request leaves through the gateway's `fetch` seam, so the spy
 * below sees the exact bearer each provider call carries. Static API keys are
 * planted everywhere the cascade could find one (stored `api_key` rows, the
 * runtime `--api-key` override, a `models.yml` config key, and provider env
 * vars); none may ever reach the wire, whether OAuth is missing, its refresh
 * fails, or every OAuth account is rejected or usage-limited.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AuthGatewayServerHandle, startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { withEnv } from "./helpers";
import { completionsChunks } from "./helpers/factory-droid";

/** The four subscription vendor routes Plan 034 benchmarks through the gateway. */
const VENDORS = ["anthropic", "openai-codex", "antigravity-cli", "cursor"] as const;
type Vendor = (typeof VENDORS)[number];

const GATEWAY_TOKEN = "gw-token";
const STATIC_LOGIN_KEY = "sk-static-login-row";
const STATIC_STORED_KEY = "sk-static-stored-row";
const STATIC_RUNTIME_KEY = "sk-static-runtime-override";
const STATIC_CONFIG_KEY = "sk-static-models-yml";
const STATIC_ENV = {
	ANTHROPIC_API_KEY: "sk-static-env-anthropic",
	OPENAI_API_KEY: "sk-static-env-openai",
	GEMINI_API_KEY: "sk-static-env-gemini",
	OPENROUTER_API_KEY: "sk-static-env-openrouter",
	CURSOR_API_KEY: "sk-static-env-cursor",
};
const STATIC_SECRETS = [
	STATIC_LOGIN_KEY,
	STATIC_STORED_KEY,
	STATIC_RUNTIME_KEY,
	STATIC_CONFIG_KEY,
	...Object.values(STATIC_ENV),
];

const USAGE_LIMIT_BODY = JSON.stringify({
	error: { type: "usage_limit_reached", message: "You have hit your ChatGPT usage limit. Try again in ~158 min." },
});

function oauthRow(vendor: Vendor, suffix: string, expires = Date.now() + 60 * 60_000) {
	return {
		type: "oauth" as const,
		access: `oauth-access-${vendor}-${suffix}`,
		refresh: `oauth-refresh-${vendor}-${suffix}`,
		expires,
		accountId: `acct-${vendor}-${suffix}`,
		email: `${suffix}@${vendor}.example`,
	};
}

/**
 * A chat ("advisor") model and a decision ("judge") model on each vendor's
 * provider id. Credentials are selected by provider id, which is the boundary
 * under test; the wire is the fetch-seam-honouring OpenAI shape so the spy
 * observes every request (the real Antigravity/Cursor transports run a CLI
 * subprocess or a global-fetch h2 stream outside the gateway seam).
 */
function chatModel(vendor: Vendor): Model<Api> {
	return buildModel({
		id: `${vendor}-advisor`,
		name: `${vendor}-advisor`,
		api: "openai-completions",
		provider: vendor,
		baseUrl: `https://upstream.${vendor}.test/v1`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 1_024,
	} as ModelSpec<"openai-completions">);
}

function judgeModel(vendor: Vendor): Model<Api> {
	return buildModel({
		id: `${vendor}-judge`,
		name: `${vendor}-judge`,
		api: "openai-decisions",
		provider: vendor,
		baseUrl: `https://upstream.${vendor}.test/v1`,
		requestModelId: "judge",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 0,
	} as ModelSpec<"openai-decisions">);
}

interface Outbound {
	url: string;
	authorization: string | null;
	/** Every header value plus the body, for a "no static secret anywhere" check. */
	wire: string;
}

describe("auth-gateway --oauth-only outbound boundary", () => {
	let dir = "";
	let storage: AuthStorage;
	let gateway: AuthGatewayServerHandle | undefined;
	let outbound: Outbound[];
	let respond: (call: number) => Response;

	const models = new Map<string, Model<Api>>();
	for (const vendor of VENDORS) {
		for (const model of [chatModel(vendor), judgeModel(vendor)]) models.set(`${model.provider}/${model.id}`, model);
	}

	const fetchSpy: FetchImpl = async (input, init) => {
		const headers = new Headers(init?.headers);
		const values: string[] = [];
		headers.forEach(value => {
			values.push(value);
		});
		outbound.push({
			url: String(input),
			authorization: headers.get("authorization"),
			wire: `${values.join("\n")}\n${typeof init?.body === "string" ? init.body : ""}`,
		});
		return respond(outbound.length);
	};

	async function openStorage(oauthOnly: boolean): Promise<void> {
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(path.join(dir, "agent.db")), {
			oauthOnly,
			copilotBillingProbe: false,
		});
	}

	/** Plant every static key source the cascade knows for `vendor`, plus its OAuth rows. */
	async function plant(vendor: Vendor, oauth: ReturnType<typeof oauthRow>[]): Promise<void> {
		await storage.credentials.set(vendor, [
			{ type: "api_key", key: STATIC_LOGIN_KEY, source: "login" },
			{ type: "api_key", key: STATIC_STORED_KEY },
			...oauth,
		]);
		storage.keys.setRuntime(vendor, STATIC_RUNTIME_KEY);
		storage.keys.setConfig(vendor, STATIC_CONFIG_KEY);
	}

	function boot(): void {
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [GATEWAY_TOKEN],
			storage,
			resolveModel: id => models.get(id),
			listModels: () => models.values(),
			version: "test",
			fetch: fetchSpy,
		});
	}

	function post(route: string, body: unknown): Promise<Response> {
		if (!gateway) throw new Error("gateway not started");
		return fetch(`${gateway.url}${route}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${GATEWAY_TOKEN}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	const advise = (vendor: Vendor) =>
		post("/v1/chat/completions", {
			model: `${vendor}/${vendor}-advisor`,
			messages: [{ role: "user", content: "advise" }],
			stream: false,
		});
	const judge = (vendor: Vendor) =>
		post("/v1/systemone", {
			model: `${vendor}/${vendor}-judge`,
			state: "Payouts failing for 3 days.",
			questions: { urgent: { type: "noul", instructions: { question: "Is this urgent?" } } },
		});

	function expectNoStaticSecretOnWire(): void {
		for (const request of outbound) {
			for (const secret of STATIC_SECRETS) expect(request.wire).not.toContain(secret);
		}
	}

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-oauth-only-"));
		outbound = [];
		respond = () =>
			new Response(`${[...completionsChunks("ok", "advisor"), "[DONE]"].map(c => `data: ${c}\n\n`).join("")}`, {
				headers: { "Content-Type": "text/event-stream" },
			});
	});

	afterEach(async () => {
		await gateway?.close();
		gateway = undefined;
		vi.restoreAllMocks();
		storage?.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("sends 0 static-key requests and answers 401 when OAuth refresh fails for every vendor", async () => {
		await withEnv({ ...STATIC_ENV, OMP_OAUTH_ONLY: undefined }, async () => {
			await openStorage(true);
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockRejectedValue(new Error("refresh endpoint unreachable"));
			for (const vendor of VENDORS) await plant(vendor, [oauthRow(vendor, "expired", Date.now() - 60_000)]);
			boot();

			for (const vendor of VENDORS) {
				for (const response of [await advise(vendor), await judge(vendor)]) {
					expect(response.status).toBe(401);
					const body = (await response.json()) as { error?: { type?: string } };
					expect(body.error?.type).toBe("authentication_error");
				}
			}
			expect(outbound).toHaveLength(0);
		});
	});

	it("enforces OMP_OAUTH_ONLY=1 per request even on a storage built without oauthOnly", async () => {
		await withEnv({ ...STATIC_ENV, OMP_OAUTH_ONLY: undefined }, async () => {
			await openStorage(false);
			// No OAuth row at all: only static sources remain.
			for (const vendor of VENDORS) await plant(vendor, []);
			boot();
			await withEnv({ OMP_OAUTH_ONLY: "1" }, async () => {
				for (const vendor of VENDORS) {
					expect((await advise(vendor)).status).toBe(401);
					expect((await judge(vendor)).status).toBe(401);
				}
			});
			expect(outbound).toHaveLength(0);
		});
	});

	it.each([...VENDORS])("routes %s through >= 1 outbound request carrying only its OAuth credential", async vendor => {
		await withEnv({ ...STATIC_ENV, OMP_OAUTH_ONLY: undefined }, async () => {
			await openStorage(true);
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
				const credential = credentials[provider];
				return credential ? { newCredentials: credential, apiKey: credential.access } : null;
			});
			const row = oauthRow(vendor, "live");
			await plant(vendor, [row]);
			boot();

			const response = await advise(vendor);
			expect(response.status).toBe(200);
			expect(outbound.length).toBeGreaterThanOrEqual(1);
			for (const request of outbound) {
				expect(request.url.startsWith(`https://upstream.${vendor}.test/`)).toBe(true);
				expect(request.authorization).toBe(`Bearer ${row.access}`);
			}
			expectNoStaticSecretOnWire();
		});
	});

	it("keeps post-401 refresh and rotation on OAuth rows, never falling back to a static key", async () => {
		await withEnv({ ...STATIC_ENV, OMP_OAUTH_ONLY: undefined }, async () => {
			await openStorage(true);
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
				const credential = credentials[provider];
				return credential ? { newCredentials: credential, apiKey: credential.access } : null;
			});
			const revoked = oauthRow("anthropic", "revoked");
			const sibling = oauthRow("anthropic", "sibling");
			await plant("anthropic", [revoked, sibling]);
			// Every OAuth account is rejected, so the pool runs dry after rotation.
			respond = () =>
				new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			boot();

			const response = await post("/v1/pi/stream", {
				model: "anthropic/anthropic-advisor",
				context: { messages: [{ role: "user", content: "advise", timestamp: 0 }] },
			});
			const events = await response.text();
			expect(events).toContain('"type":"error"');
			const bearers = new Set(outbound.map(request => request.authorization));
			// Rotation reached the sibling account and nothing else.
			expect(bearers).toEqual(new Set([`Bearer ${revoked.access}`, `Bearer ${sibling.access}`]));
			expectNoStaticSecretOnWire();
		});
	});

	it("surfaces a usage-limited OAuth account as 429 instead of spending a static key", async () => {
		await withEnv({ ...STATIC_ENV, OMP_OAUTH_ONLY: undefined }, async () => {
			await openStorage(true);
			vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
				const credential = credentials[provider];
				return credential ? { newCredentials: credential, apiKey: credential.access } : null;
			});
			const limited = oauthRow("openai-codex", "limited");
			await plant("openai-codex", [limited]);
			respond = () =>
				new Response(USAGE_LIMIT_BODY, { status: 429, headers: { "Content-Type": "application/json" } });
			boot();

			for (let attempt = 0; attempt < 2; attempt++) {
				const response = await advise("openai-codex");
				expect(response.status).toBe(429);
			}
			expect(outbound.length).toBeGreaterThanOrEqual(1);
			for (const request of outbound) expect(request.authorization).toBe(`Bearer ${limited.access}`);
			expectNoStaticSecretOnWire();
		});
	});
});
