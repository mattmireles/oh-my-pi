import { dlopen, FFIType, ptr, read } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { trialPin } from "./trial-pin";

export function requireNoAcl(files: string[]) {
	const { i32, ptr: pointer } = FFIType;
	const libc = dlopen("/usr/lib/libSystem.B.dylib", {
		acl_get_file: { args: [pointer, i32], returns: pointer },
		acl_free: { args: [pointer], returns: i32 },
		__error: { args: [], returns: pointer },
	});
	try {
		const errno = libc.symbols.__error()!;
		for (const file of files) {
			const acl = libc.symbols.acl_get_file(ptr(Buffer.from(`${file}\0`)), 0x100); // ACL_TYPE_EXTENDED
			if (acl) {
				libc.symbols.acl_free(acl);
				throw new Error("extended access");
			}
			if (read.i32(errno) !== os.constants.errno.ENOENT) throw new Error("unverified access");
		}
	} finally {
		libc.close();
	}
}

function privateDirectory(dir: string, uid: number): fs.Stats {
	const stat = fs.lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
		throw new Error("unsafe directory");
	}
	return stat;
}

// Revalidate on every snapshot, including the last check before each send.
export function loginAccount() {
	if (!trialPin || process.platform !== "darwin") return;
	const uid = process.getuid?.();
	if (uid === undefined || uid !== process.geteuid?.()) return;
	const { homedir, dev, ino } = trialPin;
	const parent = path.dirname(homedir);
	// The only components below the canonical system prefix are the two
	// directories we lstat in order. Darwin native realpath would need data
	// access to the leaf, which the metadata-only identity fence denies.
	if (path.dirname(parent) !== "/private/tmp" || path.join(parent, "home") !== homedir) return;
	const scratch = process.env.HOME;
	if (
		!scratch ||
		scratch !== process.env.TMPDIR ||
		(process.env.CFFIXED_USER_HOME !== undefined && process.env.CFFIXED_USER_HOME !== scratch) ||
		!scratch.startsWith("/private/tmp/") ||
		path.resolve(scratch) !== scratch ||
		scratch === parent ||
		scratch.startsWith(`${parent}/`) ||
		parent.startsWith(`${scratch}/`)
	)
		return;
	try {
		if (process.cwd() !== scratch || fs.realpathSync.native(scratch) !== scratch) return;
		privateDirectory(scratch, uid);
		privateDirectory(parent, uid);
		const home = privateDirectory(homedir, uid);
		if (home.dev !== dev || home.ino !== ino) return;
		requireNoAcl([scratch, parent, homedir]);
		return { uid, homedir };
	} catch {
		return;
	}
}
