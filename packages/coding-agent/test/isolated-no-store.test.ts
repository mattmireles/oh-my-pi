import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

test.skipIf(process.platform !== "darwin")(
	"scratch HOME reaches the no-store refusal in Bun and a standalone executable",
	async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-no-store-")));
		try {
			const scratch = path.join(root, "scratch");
			fs.mkdirSync(scratch, { mode: 0o700 });
			const bun = path.join(scratch, "bun");
			fs.copyFileSync(process.execPath, bun);
			const addon = `pi_natives.darwin-${process.arch}.node`;
			fs.copyFileSync(path.join(import.meta.dir, "../../natives/native", addon), path.join(scratch, addon));
			const script = path.join(scratch, "probe.js");
			const executable = path.join(scratch, "probe");
			await Bun.build({
				entrypoints: [path.join(import.meta.dir, "fixtures/isolated-no-store.ts")],
				target: "bun",
				external: ["omp-legacy-pi-modules", "@huggingface/transformers", "fastembed", "onnxruntime-node"],
				outdir: scratch,
				naming: "probe.js",
			});
			await Bun.build({
				entrypoints: [script],
				packages: "external",
				compile: { outfile: executable, executablePath: bun, autoloadDotenv: false, autoloadBunfig: false },
			});
			for (const program of [bun, executable]) {
				// Deny the entire account tree independently of HOME and the resolver under test.
				const policy = `(version 1)(allow default)(deny file-write*)
					(deny file-read* (subpath "/Users") (subpath "/System/Volumes/Data/Users"))
					(deny network*)(allow file-write* (subpath ${JSON.stringify(scratch)}))
					(deny process-fork)(deny process-exec)(allow process-exec (literal ${JSON.stringify(program)}))
					(deny file-read* (subpath ${JSON.stringify(root)}))
					(allow file-read* (subpath ${JSON.stringify(scratch)}))
					(deny file-read* (regex #"(^|/)[.]omp/agent(/|$)"))
					(deny file-read-data (regex #"(^|/)[.]env($|[.])"))
					(deny mach-lookup)(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))`;
				const env = { HOME: scratch, TMPDIR: scratch, OMP_NO_AMBIENT_KEYS: "1" };
				const fixed = { ...env, CFFIXED_USER_HOME: scratch };
				for (const [mode, operation, environment, error] of [
					["scratch", "probe", env, "unverified_subscription"],
					["boundary", "probe", fixed, "unverified_subscription"],
					["equal", "probe", fixed, "unsafe_environment"],
					["equal", "librarian-once", fixed, "unsafe_environment"],
					["scratch", "probe", { ...fixed, PI_CONFIG_DIR: scratch }, "unsafe_environment"],
					["scratch", "librarian-once", { ...fixed, XDG_CONFIG_HOME: scratch }, "unsafe_environment"],
				] as const) {
					const result = Bun.spawnSync({
						cmd: [
							"/usr/bin/sandbox-exec",
							"-p",
							policy,
							program,
							...(program === bun ? ["--no-env-file", script] : []),
							mode,
							operation,
						],
						cwd: scratch,
						env: environment,
						stdin: "ignore",
						timeout: 5000,
					});
					expect(result.exitCode, `${mode}:${operation}:${program === bun}`).toBe(1);
					expect(result.stderr.length).toBe(0);
					expect(result.stdout.equals(Buffer.from(`${JSON.stringify({ error })}\n`)), error).toBe(true);
				}
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	},
	30_000,
);
