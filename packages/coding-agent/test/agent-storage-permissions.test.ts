import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { AgentStorage } from "../src/session/agent-storage";

function mode(file: string): number {
	return fs.lstatSync(file).mode & 0o777;
}

function expectPrivate(file: string, directoryMode: number) {
	expect(mode(path.dirname(file))).toBe(directoryMode);
	for (const suffix of ["", "-wal", "-shm"]) expect(mode(file + suffix)).toBe(0o600);
}

const mask = process.env.OMP_TEST_WRITER_MASK;
if (mask === "022" || mask === "077") {
	test("managed creation tightens a shared directory but never grants missing owner rights", async () => {
		const file = getAgentDbPath();
		const dir = path.dirname(file);
		expect(file).toBe(path.join(process.env.HOME!, ".omp", "agent", "agent.db"));
		expect(fs.realpathSync(process.env.HOME!)).toBe(process.cwd());
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		fs.mkdirSync(dir);
		try {
			fs.chmodSync(dir, 0o500);
			await expect(AgentStorage.open()).rejects.toThrow();
			expect(mode(dir)).toBe(0o500);
			fs.chmodSync(dir, 0o775);
			await AgentStorage.open();
			expectPrivate(file, 0o700);
		} finally {
			fs.chmodSync(dir, 0o700);
			AgentStorage.close();
		}
	});

	test("both opening orders keep live SQLite files private, including after recovery", async () => {
		expect(process.umask()).toBe(Number.parseInt(mask, 8));
		for (const first of ["settings", "credentials"]) {
			for (const state of ["fresh", "existing", "corrupt", "header", "readonly-header"]) {
				using temp = TempDir.createSync("omp-private-store-");
				const root = temp.join(".omp");
				const dir = path.join(root, "agent");
				const file = path.join(dir, "agent.db");
				if (state !== "fresh") {
					fs.mkdirSync(dir, { recursive: true });
					fs.chmodSync(root, 0o755);
					fs.chmodSync(dir, state === "existing" ? 0o755 : 0o700);
				}
				const damaged = state === "corrupt" || state.endsWith("header");
				if (damaged) {
					const db = new Database(file);
					db.run("CREATE TABLE damaged(value TEXT)");
					db.close();
					const bytes = await Bun.file(file).bytes();
					bytes[state === "corrupt" ? 100 : 0] = 0xff;
					await Bun.write(file, bytes);
					fs.chmodSync(file, state === "readonly-header" ? 0o400 : 0o644);
				}
				let auth: SqliteAuthCredentialStore | undefined;
				try {
					if (first === "settings") await AgentStorage.open(file);
					else auth = await SqliteAuthCredentialStore.open(file);
					expectPrivate(file, state === "existing" ? 0o755 : 0o700);
					if (first === "settings") auth = await SqliteAuthCredentialStore.open(file);
					else await AgentStorage.open(file);
					expectPrivate(file, state === "existing" ? 0o755 : 0o700);
					expect(auth!.listProviders()).toEqual([]);
					expect(mode(root)).toBe(state === "fresh" ? 0o700 : 0o755);
					if (damaged) {
						const backup = fs.readdirSync(dir).find(name => name.startsWith("agent.db.corrupt-"));
						expect(mode(path.join(dir, backup!))).toBe(0o600);
					}
				} finally {
					auth?.close();
					AgentStorage.close();
				}
			}
		}
	});
} else {
	describe.skipIf(process.platform === "win32")("private SQLite writers", () => {
		for (const launchMask of ["022", "077"]) {
			test(`new and recovered stores inherit private modes under umask ${launchMask}`, () => {
				using temp = TempDir.createSync("omp-writer-home-");
				const result = Bun.spawnSync({
					// Only the child inherits this mask; the test runner can have other stores open.
					cmd: [
						"/bin/sh",
						"-c",
						'umask "$1" && shift && exec "$@"',
						"writer",
						launchMask,
						process.execPath,
						"--no-env-file",
						"--no-install",
						"test",
						import.meta.path,
					],
					cwd: temp.path(),
					env: {
						HOME: temp.path(),
						TMPDIR: temp.path(),
						CI: "1",
						BUN_CONFIG_NO_LOAD_ENV: "1",
						OMP_NO_AMBIENT_KEYS: "1",
						OMP_TEST_WRITER_MASK: launchMask,
					},
				});
				expect(result.exitCode, result.stderr.toString()).toBe(0);
			});
		}

		test("a custom store does not chmod its containing directory or adjacent files", async () => {
			using temp = TempDir.createSync("omp-writer-custom-");
			const other = temp.join("other");
			fs.chmodSync(temp.path(), 0o755);
			await Bun.write(other, "unrelated");
			fs.chmodSync(other, 0o644);
			try {
				await AgentStorage.open(temp.join("agent.db"));
				expect(mode(temp.path())).toBe(0o755);
				expect(mode(other)).toBe(0o644);
			} finally {
				AgentStorage.close();
			}
		});

		test("a private directory with readable legacy sidecars stays usable without sidecar chmod", async () => {
			using temp = TempDir.createSync("omp-wide-store-");
			const file = temp.join("agent.db");
			for (const suffix of ["-wal", "-shm"]) {
				const writer = await SqliteAuthCredentialStore.open(file);
				try {
					fs.chmodSync(file + suffix, 0o644);
					const storage = await AgentStorage.open(file);
					storage.recordModelUsage("fixture");
					const peer = await SqliteAuthCredentialStore.open(file);
					peer.close();
					expect(storage.getModelUsageOrder()).toEqual(["fixture"]);
					expect(mode(file + suffix)).toBe(0o644);
				} finally {
					fs.chmodSync(file + suffix, 0o600);
					writer.close();
					AgentStorage.close();
				}
			}
		});

		test("opening a legacy store does not drop another connection's live WAL lock", async () => {
			using temp = TempDir.createSync("omp-writer-lock-");
			const file = temp.join("agent.db");
			await AgentStorage.open(file);
			AgentStorage.close();
			using holder = new Database(file);
			holder.run("BEGIN IMMEDIATE");
			const peer = () =>
				Bun.spawnSync({
					cmd: [
						process.execPath,
						"--no-env-file",
						"--no-install",
						"-e",
						`import { Database } from "bun:sqlite";
						const db = new Database(process.argv[1]);
						db.run("PRAGMA busy_timeout=0");
						try { db.run("BEGIN IMMEDIATE"); db.run("ROLLBACK"); }
						catch (err) { if (err.code !== "SQLITE_BUSY") throw err; process.exitCode = 2; }
						db.close();`,
						file,
					],
					cwd: temp.path(),
					env: {
						HOME: temp.path(),
						TMPDIR: temp.path(),
						CI: "1",
						BUN_CONFIG_NO_LOAD_ENV: "1",
						OMP_NO_AMBIENT_KEYS: "1",
					},
				}).exitCode;
			try {
				fs.chmodSync(`${file}-shm`, 0o644);
				await AgentStorage.open(file);
				expect(peer()).toBe(2);
				holder.run("ROLLBACK");
				expect(peer()).toBe(0);
			} finally {
				AgentStorage.close();
			}
		});

		test("neither writer follows linked ancestors, main files or sidecars, or tightens unrelated files", async () => {
			using temp = TempDir.createSync("omp-writer-links-");
			const target = temp.join("unrelated");
			await Bun.write(target, "unrelated");
			fs.chmodSync(target, 0o644);
			const reject = async (file: string) => {
				await expect(AgentStorage.open(file)).rejects.toThrow();
				await expect(SqliteAuthCredentialStore.open(file)).rejects.toThrow();
				expect(mode(target)).toBe(0o644);
				expect(await Bun.file(target).text()).toBe("unrelated");
			};
			const outside = temp.join("outside");
			fs.mkdirSync(outside);
			fs.chmodSync(outside, 0o755);
			fs.symlinkSync(outside, temp.join("linked"));
			await reject(temp.join("linked", "agent", "agent.db"));
			expect(fs.readdirSync(outside)).toEqual([]);
			expect(mode(outside)).toBe(0o755);
			fs.chmodSync(outside, 0o775);
			await reject(path.join(outside, "agent", "agent.db"));
			expect(fs.readdirSync(outside)).toEqual([]);
			for (const suffix of ["", "-wal", "-shm", "-journal"]) {
				const file = temp.join(`store${suffix}.db`);
				if (suffix) fs.closeSync(fs.openSync(file, "wx", 0o600));
				for (const link of [fs.symlinkSync, fs.linkSync]) {
					link(target, file + suffix);
					await reject(file);
					fs.unlinkSync(file + suffix);
				}
				if (!suffix) continue;
				fs.unlinkSync(file);
				const contents = "unrelated";
				await Bun.write(file + suffix, contents);
				fs.chmodSync(file + suffix, 0o644);
				await reject(file);
				expect(mode(file + suffix)).toBe(0o644);
				expect(await Bun.file(file + suffix).text()).toBe(contents);
			}
		});
	});
}
