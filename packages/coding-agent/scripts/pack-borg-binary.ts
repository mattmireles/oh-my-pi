#!/usr/bin/env bun
/**
 * Packs the compiled standalone `omp` (dist/omp, from `bun scripts/build-binary.ts`) as the
 * `@oh-my-pi/pi-coding-agent` tarball Borg.app bundles and installs with `bun add <tgz>`.
 *
 * The package's `bin` is the Mach-O itself and it has no dependencies: the binary carries the
 * runtime, the code and the native addon. Apple's notary service unpacks archives inside an app
 * bundle and rejects an ad-hoc signed executable in one ("not signed with a valid Developer ID
 * certificate, no secure timestamp, hardened runtime not enabled"), so this script re-signs the
 * binary with a Developer ID identity, the hardened runtime and `scripts/macos-entitlements.plist`
 * (JIT, unsigned executable memory, library validation off for the extracted addon) before packing.
 *
 * Usage: OMP_CODESIGN_IDENTITY="Developer ID Application: …" bun scripts/pack-borg-binary.ts [outDir]
 * Prints the tarball path and its SHA-256. outDir defaults to the current directory.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const packageDir = path.join(import.meta.dir, "..");
const repoRoot = path.join(packageDir, "..", "..");
const binary = path.join(packageDir, "dist", "omp");
const entitlements = path.join(repoRoot, "scripts", "macos-entitlements.plist");

const identity = Bun.env.OMP_CODESIGN_IDENTITY;
if (!identity) throw new Error("OMP_CODESIGN_IDENTITY is required: an ad-hoc signed binary fails Borg.app notarization");
if (!fs.existsSync(binary)) throw new Error(`${binary} is missing; run \`bun scripts/build-binary.ts\` first`);
const outDir = path.resolve(process.argv[2] ?? ".");
fs.mkdirSync(outDir, { recursive: true });

const source = (await Bun.file(path.join(packageDir, "package.json")).json()) as Record<string, unknown>;
const version = String(source.version);
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pack-"));
try {
	const pkg = path.join(stage, "package");
	fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
	const staged = path.join(pkg, "dist", "omp");
	fs.copyFileSync(binary, staged);
	fs.chmodSync(staged, 0o755);
	await $`codesign --force --options runtime --timestamp --sign ${identity} --entitlements ${entitlements} --identifier omp-darwin-arm64 ${staged}`;
	await $`codesign --verify --strict ${staged}`;

	for (const file of ["README.md", "THIRD-PARTY-NOTICES.txt", "LICENSE"]) {
		fs.copyFileSync(path.join(packageDir, file), path.join(pkg, file));
	}
	const manifest = {
		name: source.name,
		version,
		description: source.description,
		license: source.license,
		repository: source.repository,
		bin: { omp: "dist/omp" },
		files: ["dist/omp", "README.md", "THIRD-PARTY-NOTICES.txt", "LICENSE"],
	};
	await Bun.write(path.join(pkg, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);

	const packed = (await $`bun pm pack --destination ${stage} --quiet`.cwd(pkg).text()).trim();
	const out = path.join(outDir, `omp-${version.replace("+", "-")}.tgz`);
	fs.copyFileSync(packed.startsWith("/") ? packed : path.join(stage, packed), out);
	const sha256 = new Bun.CryptoHasher("sha256").update(fs.readFileSync(out)).digest("hex");
	console.log(`${out}\nsha256 ${sha256}`);
} finally {
	fs.rmSync(stage, { recursive: true, force: true });
}
