import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthStorage,
	type AuthStorageOptions,
	type OAuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import * as claudeUsage from "@oh-my-pi/pi-ai/usage/claude";

const HOUR = 3_600_000;

function oauth(identity: Partial<OAuthCredential>): OAuthCredential {
	return {
		type: "oauth",
		access: `oat-${Math.random()}`,
		refresh: "refresh",
		expires: Date.now() + HOUR,
		...identity,
	};
}

/** A Claude report speaking for whichever login probed it, unless `reportEmail` overrides the identity. */
function reportFor(params: UsageFetchParams, reportEmail?: string): UsageReport {
	const fetchedAt = Date.now();
	return {
		provider: "anthropic",
		fetchedAt,
		limits: [
			{
				id: "anthropic:7d",
				label: "Weekly",
				scope: { provider: "anthropic", windowId: "7d", shared: true },
				window: { id: "7d", label: "7 Day", durationMs: 7 * 24 * HOUR, resetsAt: fetchedAt + 24 * HOUR },
				amount: { usedFraction: 0.4, unit: "percent" },
				status: "ok",
			},
		],
		metadata: {
			...(params.credential.accountId ? { accountId: params.credential.accountId } : {}),
			...((reportEmail ?? params.credential.email) ? { email: reportEmail ?? params.credential.email } : {}),
		},
	};
}

describe("usage pools", () => {
	let dir: string;
	let keyPath: string;
	let store: SqliteAuthCredentialStore;
	const storages: AuthStorage[] = [];

	async function storageWith(
		credentials: OAuthCredential[],
		options: AuthStorageOptions = {},
		upsert = true,
	): Promise<AuthStorage> {
		if (upsert) for (const credential of credentials) await store.upsertAuthCredential("anthropic", credential);
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			usagePoolKeyPath: keyPath,
			...options,
		});
		storages.push(storage);
		await storage.credentials.reload();
		return storage;
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-usage-pool-"));
		keyPath = path.join(dir, "usage-pool.key");
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => reportFor(params));
	});

	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
		vi.restoreAllMocks();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("gives two accounts of one provider two opaque pools that name neither account", async () => {
		const storage = await storageWith([
			oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" }),
			oauth({ accountId: "acct-beta-5678", email: "beta@example.com" }),
		]);
		const reports = (await storage.usage.reports()) ?? [];
		expect(reports).toHaveLength(2);
		const pools = storage.usage.pools(reports).map(binding => binding?.pool);

		expect(pools.every(pool => pool !== undefined && /^[0-9a-f]{64}$/.test(pool))).toBe(true);
		expect(new Set(pools).size).toBe(2);
		for (const pool of pools) {
			for (const secret of ["acct-alpha-1234", "acct-beta-5678", "alpha@example.com", "beta@example.com"]) {
				expect(pool).not.toContain(secret);
			}
		}
	});

	it("binds each stored login's pool key to the identity key that restricts a session to it", async () => {
		const storage = await storageWith([
			oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" }),
			oauth({ accountId: "acct-beta-5678", email: "beta@example.com" }),
		]);
		const reports = (await storage.usage.reports()) ?? [];
		const reported = new Set(storage.usage.pools(reports).map(binding => binding?.pool));
		const logins = storage.usage.credentialPools("anthropic");

		// The pool a request is scheduled on is the pool its usage reports carry, and names one login.
		expect(new Set(logins.map(login => login.pool))).toEqual(reported);
		expect(logins.map(login => login.identityKey).sort()).toEqual([
			"email:alpha@example.com",
			"email:beta@example.com",
		]);
		expect(storage.usage.credentialPools("openai-codex")).toEqual([]);
	});

	it("keeps an account's pool across processes sharing the installation key, and only there", async () => {
		const credential = oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" });
		const first = await storageWith([credential]);
		const reports = (await first.usage.reports()) ?? [];
		const pool = first.usage.pools(reports)[0]?.pool;

		const again = new AuthStorage(store, {
			usageProviderResolver: () => claudeUsage.claudeUsageProvider,
			usagePoolKeyPath: keyPath,
		});
		storages.push(again);
		await again.credentials.reload();
		expect(again.usage.pools(reports)[0]?.pool).toBe(pool!);
		expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);

		const elsewhere = new AuthStorage(store, {
			usageProviderResolver: () => claudeUsage.claudeUsageProvider,
			usagePoolKeyPath: path.join(dir, "other.key"),
		});
		storages.push(elsewhere);
		await elsewhere.credentials.reload();
		expect(elsewhere.usage.pools(reports)[0]?.pool).not.toBe(pool!);
	});

	it("leaves quota unknown without a verified stable identity", async () => {
		const storage = await storageWith([
			oauth({}),
			oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" }),
		]);
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params =>
			// The second login's report speaks for a different member than the stored login.
			reportFor(params, params.credential.email ? "intruder@example.com" : undefined),
		);
		const reports = (await storage.usage.reports()) ?? [];
		expect(reports.length).toBeGreaterThan(0);

		expect(storage.usage.pools(reports).every(binding => binding === undefined)).toBe(true);
		// Never minted a secret for reports without a pool.
		expect(fs.existsSync(keyPath)).toBe(false);
	});

	it("gates each limit to the models the provider strategy scopes it to, overage wallets to none", async () => {
		const weeklyTier = (tier: string): UsageLimit => ({
			id: `anthropic:7d:${tier}`,
			label: `Claude 7 Day (${tier})`,
			scope: { provider: "anthropic", windowId: "7d", tier },
			window: { id: "7d", label: "7 Day", durationMs: 7 * 24 * HOUR },
			amount: { usedFraction: 0.9, unit: "percent" },
		});
		const extra: UsageLimit = {
			id: "anthropic:extra",
			label: "Claude Extra Usage",
			scope: { provider: "anthropic", windowId: "extra" },
			amount: { used: 12, limit: 100, unit: "usd" },
		};
		vi.spyOn(claudeUsage.claudeUsageProvider, "fetchUsage").mockImplementation(async params => {
			const report = reportFor(params);
			// A usage-billed seat: no included windows, so Extra Usage is the account's quota.
			if (params.credential.email === "beta@example.com") {
				return { ...report, limits: [extra], metadata: { ...report.metadata, spendOnly: true } };
			}
			return { ...report, limits: [...report.limits, weeklyTier("opus"), weeklyTier("fable"), extra] };
		});
		const storage = await storageWith([
			oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" }),
			oauth({ accountId: "acct-beta-5678", email: "beta@example.com" }),
		]);
		const reports = (await storage.usage.reports()) ?? [];
		const modelIds = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5", "claude-mythos-5"];
		const gates = storage.usage.pools(reports, { modelIds: { anthropic: modelIds } }).map(binding => binding?.gates);
		const byEmail = (email: string) => gates[reports.findIndex(report => report.metadata?.email === email)];

		// The Opus-only weekly cap does not gate Sonnet; the Fable row meters Fable and Mythos.
		expect(byEmail("alpha@example.com")).toEqual([
			{ limitId: "anthropic:7d" },
			{ limitId: "anthropic:7d:opus", modelIds: ["claude-opus-5-5"] },
			{ limitId: "anthropic:7d:fable", modelIds: ["claude-fable-5", "claude-mythos-5"] },
		]);
		expect(byEmail("beta@example.com")).toEqual([{ limitId: "anthropic:extra" }]);
	});

	it("exports the reserve credential selection holds on each account", async () => {
		const credentials = [
			oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" }),
			oauth({ accountId: "acct-beta-5678", email: "beta@example.com" }),
		];
		const unconfigured = await storageWith(credentials);
		const reports = (await unconfigured.usage.reports()) ?? [];
		// Selection keeps no reserve until some account of the provider has a policy.
		expect(unconfigured.usage.pools(reports).map(binding => binding?.reserveFraction)).toEqual([
			undefined,
			undefined,
		]);

		const configured = await storageWith(
			credentials,
			{
				accountPolicies: [{ provider: "anthropic", account: { email: "alpha@example.com" }, reservePct: 25 }],
				defaultReservePct: 12,
			},
			false,
		);
		const reserves = configured.usage.pools(reports).map(binding => binding?.reserveFraction);
		const byEmail = (email: string) => reserves[reports.findIndex(report => report.metadata?.email === email)];
		expect(byEmail("alpha@example.com")).toBe(0.25);
		expect(byEmail("beta@example.com")).toBe(0.12);
	});

	it("refuses a key file other users can read until it is restricted to its owner", async () => {
		fs.writeFileSync(keyPath, `${"ab".repeat(32)}\n`);
		fs.chmodSync(keyPath, 0o644);
		const storage = await storageWith([oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" })]);
		const reports = (await storage.usage.reports()) ?? [];

		const chmod = vi.spyOn(fs, "fchmodSync").mockImplementation(() => {
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		});
		expect(storage.usage.pools(reports)).toEqual([undefined]);
		chmod.mockRestore();

		// The refused secret was not cached: once repairable, the same file keys the pool.
		expect(storage.usage.pools(reports)[0]?.pool).toMatch(/^[0-9a-f]{64}$/);
		expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
	});

	it("returns only the account's own recorded history", async () => {
		const storage = await storageWith([
			oauth({ accountId: "acct-alpha-1234", email: "alpha@example.com" }),
			oauth({ accountId: "acct-beta-5678", email: "beta@example.com" }),
		]);
		const reports = (await storage.usage.reports()) ?? [];
		const bindings = storage.usage.pools(reports);

		for (const [index, binding] of bindings.entries()) {
			expect(binding?.history).toEqual([
				{
					limitId: "anthropic:7d",
					recordedAt: reports[index]!.fetchedAt,
					usedFraction: 0.4,
					resetsAt: reports[index]!.limits[0]!.window!.resetsAt!,
				},
			]);
		}
	});
});
