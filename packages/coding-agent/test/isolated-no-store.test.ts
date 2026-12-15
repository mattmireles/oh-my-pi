import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { isolatedTrialFiles } from "../scripts/isolated-trial";
import { trialPin } from "../src/cli/isolated/trial-pin";

test.skipIf(process.platform !== "darwin")(
	"only the compiled synthetic identity reaches the fenced subscription store",
	async () => {
		// No checked-in or inherited account is a fixture. Keep both trees outside /Users.
		expect(trialPin).toBeUndefined();
		const root = fs.mkdtempSync("/private/tmp/omp-standalone-");
		const parent = fs.mkdtempSync("/private/tmp/omp-fixture-");
		const home = path.join(parent, "home");
		const scratch = path.join(root, "scratch");
		const profile = path.join(home, ".omp");
		const agent = path.join(profile, "agent");
		const file = path.join(agent, "agent.db");
		const literal = (name: string) => `(literal ${JSON.stringify(name)})`;
		const store = `(allow file-read-metadata ${literal(profile)} ${literal(agent)} ${literal(`${file}-journal`)})
			(allow file-read* ${literal(file)} ${literal(`${file}-wal`)} ${literal(`${file}-shm`)})`;
		try {
			fs.mkdirSync(scratch, { mode: 0o700 });
			fs.mkdirSync(home, { mode: 0o700 });
			const { dev, ino } = fs.lstatSync(home);
			const pin = { homedir: home, dev, ino };
			const bun = path.join(scratch, "bun");
			fs.copyFileSync(process.execPath, bun);
			const addon = `pi_natives.darwin-${process.arch}.node`;
			fs.copyFileSync(path.join(import.meta.dir, "../../natives/native", addon), path.join(scratch, addon));
			const script = path.join(scratch, "probe.js");
			const executable = path.join(scratch, "probe");
			const build = {
				entrypoints: [path.join(import.meta.dir, "fixtures/isolated-no-store.ts")],
				target: "bun" as const,
				external: ["omp-legacy-pi-modules", "@huggingface/transformers", "fastembed", "onnxruntime-node"],
				outdir: scratch,
			};
			await Bun.build({ ...build, naming: "ordinary.js" });
			await Bun.build({ ...build, files: isolatedTrialFiles(pin), naming: "probe.js" });
			await Bun.build({
				entrypoints: [script],
				packages: "external",
				compile: { outfile: executable, executablePath: bun, autoloadDotenv: false, autoloadBunfig: false },
			});
			const env = { HOME: scratch, TMPDIR: scratch, OMP_NO_AMBIENT_KEYS: "1" };
			const fixed = { ...env, CFFIXED_USER_HOME: scratch };
			function run(
				expected: "unsafe_environment" | "unverified_subscription" | readonly string[],
				status: number,
				grants = "",
				program = executable,
				mode = "scratch",
				operation = "probe",
				environment: Record<string, string> = fixed,
			) {
				const standalone = program === executable;
				const policy = `(version 1)(allow default)(deny file-write*)
					(deny file-read* (subpath "/Users") (subpath "/System/Volumes/Data/Users"))
					(deny file-read* (regex #"^/private/tmp/borg-080-(isolated[.]|proof-)"))
					(deny network*)(allow file-write* (subpath ${JSON.stringify(scratch)}))
					(deny process-fork)(deny process-exec)(allow process-exec ${literal(standalone ? executable : bun)})
					(deny file-read* (subpath ${JSON.stringify(root)}))(allow file-read* (subpath ${JSON.stringify(scratch)}))
					(deny file-read* (subpath ${JSON.stringify(parent)}))
					(allow file-read-metadata ${literal(parent)} ${literal(home)})
					${grants}
					(deny file-read-data (regex #"(^|/)[.]env($|[.])"))
					(deny mach-lookup)(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))`;
				const policyFile = path.join(root, "control.sb");
				fs.writeFileSync(policyFile, policy, { mode: 0o600 });
				const result = Bun.spawnSync({
					cmd: [
						"/usr/bin/sandbox-exec",
						"-f",
						policyFile,
						...(standalone ? [executable] : [bun, "--no-env-file", "--no-install", program]),
						mode,
						operation,
					],
					cwd: scratch,
					env: environment,
					stdin: "ignore",
					timeout: 10_000,
				});
				expect(result.signalCode, `${mode}:${standalone}`).toBeUndefined();
				expect(result.exitCode, `${mode}:${standalone}`).toBe(status);
				expect(result.stderr.length).toBe(0);
				if (typeof expected === "string") {
					const frame = Buffer.from(`${JSON.stringify({ error: expected })}\n`);
					expect(result.stdout.equals(frame), expected).toBe(true);
				} else {
					const output = result.stdout.toString();
					const frame = JSON.parse(output);
					const providers = (rows: { provider: string }[]) => new Set(rows.map(row => row.provider));
					expect(output === `${JSON.stringify(frame)}\n`).toBe(true);
					expect(providers(frame.accounts)).toEqual(new Set(expected));
					expect(providers(frame.models)).toEqual(new Set(expected));
					expect(output.includes(parent) || output.includes("synthetic-account")).toBe(false);
				}
			}

			for (const program of [script, executable]) {
				run("unverified_subscription", 1, "", program, "scratch", "probe", env);
				run("unsafe_environment", 1, "", program, "equal");
				run("unsafe_environment", 1, "", program, "equal", "librarian-once");
				run("unsafe_environment", 1, "", program, "scratch", "probe", { ...fixed, PI_CONFIG_DIR: scratch });
				run("unsafe_environment", 1, "", program, "scratch", "librarian-once", {
					...fixed,
					XDG_CONFIG_HOME: scratch,
				});
			}
			// Change the identity, not the pinned build. Never link or move a populated store.
			const moved = path.join(parent, "moved");
			fs.renameSync(home, moved);
			run("unsafe_environment", 1);
			fs.mkdirSync(home, { mode: 0o700 });
			run("unsafe_environment", 1);
			fs.rmdirSync(home);
			fs.symlinkSync(moved, home);
			run("unsafe_environment", 1);
			fs.unlinkSync(home);
			fs.renameSync(moved, home);
			for (const dir of [parent, home]) {
				fs.chmodSync(dir, 0o755);
				run("unsafe_environment", 1);
				fs.chmodSync(dir, 0o700);
				const acl = Bun.spawnSync(["/bin/chmod", "+a", "everyone allow readattr", dir]);
				expect(acl.exitCode).toBe(0);
				run("unsafe_environment", 1);
				expect(Bun.spawnSync(["/bin/chmod", "-N", dir]).exitCode).toBe(0);
			}
			await Bun.build({
				...build,
				files: isolatedTrialFiles(pin),
				naming: "mismatch.js",
				banner: "process.geteuid = () => process.getuid() + 1;",
			});
			run("unsafe_environment", 1, "", path.join(scratch, "mismatch.js"));

			fs.mkdirSync(agent, { mode: 0o700, recursive: true });
			fs.closeSync(fs.openSync(file, "wx", 0o600));
			const db = new Database(file);
			const writer = new SqliteAuthCredentialStore(db);
			try {
				const expires = Date.now() + 3600_000;
				const accountId = "synthetic-account";
				const grant = { type: "oauth" as const, accountId, refresh: "synthetic", expires };
				const claims = {
					exp: Math.floor(expires / 1000),
					"https://api.openai.com/auth": { chatgpt_account_id: accountId },
				};
				await writer.upsertAuthCredential("anthropic", {
					...grant,
					access: "sk-ant-oat01-synthetic",
					orgId: "synthetic-org",
					scope: "user:inference",
				});
				await writer.upsertAuthCredential("openai-codex", {
					...grant,
					access: `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`,
					orgId: accountId,
				});
				run("unsafe_environment", 1, store, path.join(scratch, "ordinary.js"));
				for (const program of [script, executable]) run("unverified_subscription", 1, "", program, "boundary");
				run(["anthropic", "openai-codex"], 0, store);
				db.run("UPDATE auth_credentials SET data=json_set(data,'$.expires',1) WHERE provider='anthropic'");
				run(["openai-codex"], 0, store);
				db.run("UPDATE auth_credentials SET disabled_cause='revoked' WHERE provider='openai-codex'");
				run("unverified_subscription", 4, store);
				db.run("UPDATE auth_credentials SET disabled_cause='revoked'");
				run([], 0, store);
			} finally {
				writer.close();
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(parent, { recursive: true, force: true });
		}
	},
	45_000,
);
