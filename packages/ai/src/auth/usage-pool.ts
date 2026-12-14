/**
 * Opaque subscription pool keys for hosts that schedule work across subscriptions (an RPC host's
 * `get_subscription_usage` pools). A key is HMAC-SHA256 under an installation-local random secret over
 * the provider whose usage endpoint verified a report and the stable identity of the account it speaks
 * for ({@link usageStableIdentity}). Keys stay the same across processes of one installation, mean
 * nothing anywhere else, and contain no account identifier, email or credential.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, logger } from "@oh-my-pi/pi-utils";

/** File in the agent dir holding the installation's pool-key secret: 64 hex chars, mode 0600. */
export const USAGE_POOL_KEY_FILE = "usage-pool.key";

const SECRET_PATTERN = /^[0-9a-f]{64}$/;
const secrets = new Map<string, string>();

/**
 * The pool-key secret persisted at `filePath`, created on first use. Undefined when it can be neither
 * read nor persisted: a per-process secret would give every restart new pools, each looking like
 * capacity nobody has used yet.
 */
export function usagePoolSecret(filePath = path.join(getAgentDir(), USAGE_POOL_KEY_FILE)): string | undefined {
	const cached = secrets.get(filePath);
	if (cached) return cached;
	const secret = readSecret(filePath) ?? createSecret(filePath);
	if (secret) secrets.set(filePath, secret);
	return secret;
}

/** The opaque pool key of `identity`'s subscription at `provider`, as 64 lowercase hex chars. */
export function usagePoolKey(secret: string, provider: string, identity: string): string {
	const hmac = new Bun.CryptoHasher("sha256", secret);
	hmac.update(`omp-usage-pool/v1\n${provider}\n${identity}`);
	return hmac.digest("hex");
}

function readSecret(filePath: string): string | undefined {
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf8").trim();
	} catch {
		return undefined;
	}
	if (!SECRET_PATTERN.test(text)) {
		// Replacing it would silently re-key every pool; leave the repair to the user.
		logger.warn("Usage pool key file is malformed; subscription pools stay unknown", { path: filePath });
		return undefined;
	}
	try {
		if ((fs.statSync(filePath).mode & 0o077) !== 0) fs.chmodSync(filePath, 0o600);
	} catch {}
	return text;
}

/** Publish a new secret atomically: a hard link either installs the complete file or finds a winner's. */
function createSecret(filePath: string): string | undefined {
	const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
	const tmpPath = `${filePath}.${process.pid}.${Bun.nanoseconds()}.tmp`;
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
		fs.writeFileSync(tmpPath, `${secret}\n`, { mode: 0o600, flag: "wx" });
		fs.linkSync(tmpPath, filePath);
		return secret;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return readSecret(filePath);
		logger.warn("Usage pool key could not be persisted; subscription pools stay unknown", {
			path: filePath,
			error: String(error),
		});
		return undefined;
	} finally {
		try {
			fs.unlinkSync(tmpPath);
		} catch {}
	}
}
