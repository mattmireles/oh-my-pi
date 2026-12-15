import * as fs from "node:fs/promises";
import * as path from "node:path";
import { version } from "../packages/coding-agent/package.json" with { type: "json" };
import { compileCodingAgent } from "../packages/coding-agent/scripts/compile-binary";

// This private revision accepts exactly one canonical pre-build tuple. The
// signed post-build manifest is a supervisor input, never an engine input.
const commitment = "adff840a1ae2d2069337076810bb57c41d67c03e9ded70b32c263f95e941aa11";

async function build() {
	const repoRoot = path.resolve(import.meta.dir, "..");
	const packageDir = path.join(repoRoot, "packages/coding-agent");
	const outfile = process.argv[2];
	if (
		process.platform !== "darwin" ||
		version !== "19.6.1+borg.45" ||
		process.argv.length !== 3 ||
		outfile !== path.join(repoRoot, "private-080/omp")
	)
		throw new Error("private build refused");
	let input = "";
	for await (const chunk of Bun.stdin.stream()) {
		if (input.length + chunk.length > 2048) throw new Error("private build refused");
		input += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
	}
	if (input.endsWith("\n")) input = input.slice(0, -1);
	if (Bun.CryptoHasher.hash("sha256", input, "hex") !== commitment) throw new Error("private build refused");
	await fs.mkdir(path.dirname(outfile), { mode: 0o700 });
	await compileCodingAgent({
		repoRoot,
		entrypoint: path.join(packageDir, "src/cli.ts"),
		outfile,
		native: { platform: process.platform, arch: process.arch },
		executablePath: process.execPath,
		isolatedTrial: JSON.parse(input),
	});
}

if (import.meta.main) {
	try {
		await build();
	} catch {
		process.exitCode = 1;
	}
}
