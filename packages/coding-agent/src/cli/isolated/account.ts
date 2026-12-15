import { dlopen, FFIType, ptr, read } from "bun:ffi";
import * as path from "node:path";

let account: Readonly<{ uid: number; homedir: string }> | undefined;

// Bun's os.userInfo().homedir follows HOME. Pin the login directory independently
// for this one-shot process, including every pre-send subscription recheck.
export function loginAccount() {
	const uid = process.getuid?.();
	if (process.platform !== "darwin" || uid === undefined || uid !== process.geteuid?.()) return;
	if (account) return account.uid === uid ? account : undefined;
	if (process.arch !== "arm64" && process.arch !== "x64") return;
	try {
		const { u32, ptr: pointer, u64, i32 } = FFIType;
		const libc = dlopen("/usr/lib/libSystem.B.dylib", {
			getpwuid_r: { args: [u32, pointer, pointer, u64, pointer], returns: i32 },
		});
		try {
			// Darwin LP64 <pwd.h>: sizeof(passwd) = 72, pw_uid @ 16, pw_dir @ 48.
			const record = new Uint8Array(72);
			const buffer = new Uint8Array(16 * 1024);
			const result = new BigUint64Array(1);
			if (libc.symbols.getpwuid_r(uid, record, buffer, buffer.length, result) !== 0) return;
			if (read.ptr(ptr(result)) !== ptr(record) || read.u32(ptr(record), 16) !== uid) return;
			const start = read.ptr(ptr(record), 48) - ptr(buffer);
			if (start < 0 || start >= buffer.length) return;
			const end = buffer.indexOf(0, start);
			if (end <= start) return;
			const homedir = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(start, end));
			if (!path.isAbsolute(homedir) || homedir === "/" || path.resolve(homedir) !== homedir) return;
			account = Object.freeze({ uid, homedir });
			return account;
		} finally {
			libc.close();
		}
	} catch {
		return;
	}
}
