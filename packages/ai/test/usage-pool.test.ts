import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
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

	async function storageWith(credentials: OAuthCredential[], poolKeyPath = keyPath): Promise<AuthStorage> {
		for (const credential of credentials) await store.upsertAuthCredential("anthropic", credential);
		const storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsage.claudeUsageProvider : undefined),
			usagePoolKeyPath: poolKeyPath,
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
