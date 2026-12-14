/**
 * Opaque subscription pool keys for hosts that schedule work across subscriptions (an RPC host's
 * `get_subscription_usage` pools). A key is HMAC-SHA256 under an installation-local random secret over
 * the provider whose usage endpoint verified a report and the stable identity of the account it speaks
 * for ({@link usageStableIdentity}). Keys stay the same across processes of one installation, mean
 * nothing anywhere else, and contain no account identifier, email or credential.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, isEnoent, logger } from "@oh-my-pi/pi-utils";

/** File in the agent dir holding the installation's pool-key secret: 64 hex chars, mode 0600. */
export const USAGE_POOL_KEY_FILE = "usage-pool.key";

const SECRET_PATTERN = /^[0-9a-f]{64}$/;
const secrets = new Map<string, string>();

/**
 * The pool-key secret persisted at `filePath`, created on first use. Undefined when it can be neither
 * read nor persisted: a per-process secret would give every restart new pools, each looking like
 * capacity nobody has used yet. Also undefined while the file is readable by other users and cannot
 * be restricted to its owner: such a secret may already be known elsewhere.
 */
export function usagePoolSecret(filePath = path.join(getAgentDir(), USAGE_POOL_KEY_FILE)): string | undefined {
	const cached = secrets.get(filePath);
	if (cached) return cached;
	const stored = readSecret(filePath);
	const secret = stored === null ? createSecret(filePath) : stored;
	if (secret) secrets.set(filePath, secret);
	return secret;
}

/** The opaque pool key of `identity`'s subscription at `provider`, as 64 lowercase hex chars. */
export function usagePoolKey(secret: string, provider: string, identity: string): string {
	const hmac = new Bun.CryptoHasher("sha256", secret);
	hmac.update(`omp-usage-pool/v1\n${provider}\n${identity}`);
	return hmac.digest("hex");
}

/** The secret stored at `filePath`: `null` when no file exists, undefined when one exists but is unusable. */
function readSecret(filePath: string): string | null | undefined {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (error) {
		if (isEnoent(error)) return null;
		logger.warn("Usage pool key file is unreadable; subscription pools stay unknown", {
			path: filePath,
			error: String(error),
		});
		return undefined;
	}
	try {
		const text = fs.readFileSync(fd, "utf8").trim();
		if (!SECRET_PATTERN.test(text)) {
			// Replacing it would silently re-key every pool; leave the repair to the user.
			logger.warn("Usage pool key file is malformed; subscription pools stay unknown", { path: filePath });
			return undefined;
		}
		if ((fs.fstatSync(fd).mode & 0o077) !== 0) {
			try {
				fs.fchmodSync(fd, 0o600);
			} catch {}
			if ((fs.fstatSync(fd).mode & 0o077) !== 0) {
				logger.warn("Usage pool key file is readable by other users and cannot be restricted; pools stay unknown", {
					path: filePath,
				});
				return undefined;
			}
		}
		return text;
	} catch (error) {
		logger.warn("Usage pool key file is unreadable; subscription pools stay unknown", {
			path: filePath,
			error: String(error),
		});
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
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
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return readSecret(filePath) ?? undefined;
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
