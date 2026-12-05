/**
 * Process-level guards for a sharded engine. A shard hosts several sessions, so anything that ends or
 * moves the whole process from inside one session's work must fail loudly instead of reaching its siblings.
 *
 * - `process.exit` throws {@link ShardProcessExitError}: the caller's own stack fails (a tool, an
 *   extension handler), the process stays. The shard's real exits use `postmortem.exitProcess`, which
 *   reads the native exit through the stamp below (the same convention `withHostGuard` uses).
 * - `process.chdir` throws: the shard never changes its directory, sessions carry their own cwd.
 * - With `trapCwd`, `process.cwd()` called from the engine's own sources throws: in a shard it names the
 *   launch directory, which is no session's directory. Off in production; the engine's tests turn it on.
 * - `process.env` (and `Bun.env`, the same object) is a view: a write made by a session's code is kept in
 *   that session's environment (`ShardSessionScope.env`, which the commands and workers it starts inherit);
 *   a read there sees it; code outside any session reads and writes the real environment. A deletion drops
 *   the session's own value only (a child's inherited variable cannot be unset).
 * - `getProjectDir()` / `setProjectDir()` are guarded in pi-utils (`enterShardProcess`).
 */
import { currentShardSession, enterShardProcess, postmortem } from "@oh-my-pi/pi-utils";

/** Thrown by `process.exit` inside a shard. */
export class ShardProcessExitError extends Error {
	constructor(readonly code: number | string | null | undefined) {
		super(
			`process.exit(${code === undefined ? "" : String(code)}) called inside a sharded engine: it would end every session. ` +
				"End the session instead.",
		);
		this.name = "ShardProcessExitError";
	}
}

export interface ShardGuardOptions {
	/** `getProjectDir()` defaults throw even inside a session scope (the engine's tests). */
	strict: boolean;
	/** `process.cwd()` from the engine's own sources throws (the engine's tests). */
	trapCwd: boolean;
	/** Record which call sites defaulted to the project directory (non-strict only). */
	traceProjectDir?: boolean;
}

let installed = false;

/** Whether the guards of {@link installShardGuards} are in force. */
export function shardGuardsInstalled(): boolean {
	return installed;
}

/** Installs the guards once for this process. */
export function installShardGuards(options: ShardGuardOptions): void {
	if (installed) return;
	installed = true;
	enterShardProcess({ strict: options.strict, trace: options.traceProjectDir === true });

	const nativeExit = process.exit;
	const exitGuard = ((code?: number | string | null) => {
		throw new ShardProcessExitError(code);
	}) as typeof process.exit;
	Reflect.set(exitGuard, postmortem.NATIVE_PROCESS_EXIT, nativeExit);
	process.exit = exitGuard;
	// Bun's `process.exit` falls through to `reallyExit`: guard it the same way.
	if (typeof process.reallyExit === "function") {
		const nativeReally = process.reallyExit;
		const reallyGuard = ((code?: number) => {
			throw new ShardProcessExitError(code);
		}) as typeof process.reallyExit;
		Reflect.set(reallyGuard, postmortem.NATIVE_PROCESS_EXIT, nativeReally);
		process.reallyExit = reallyGuard;
	}

	process.chdir = ((directory: string) => {
		throw new Error(`process.chdir(${directory}) called inside a sharded engine: sessions carry their own cwd`);
	}) as typeof process.chdir;

	installSessionEnvironment();

	if (options.trapCwd) {
		const nativeCwd = process.cwd.bind(process);
		process.cwd = (() => {
			const stack = new Error().stack ?? "";
			// Frame 0 is this closure; a caller inside the engine's sources is the leak.
			if (/\/coding-agent\/src\//.test(stack.split("\n").slice(2, 6).join("\n"))) {
				throw new Error("process.cwd() called by engine code inside a sharded engine: use the session's cwd");
			}
			return nativeCwd();
		}) as typeof process.cwd;
	}
}

/** Replaces `process.env` and `Bun.env` with the per-session view described in the file header. */
function installSessionEnvironment(): void {
	const real = process.env;
	const own = (scope: ReturnType<typeof currentShardSession>, key: PropertyKey): scope is NonNullable<typeof scope> =>
		scope?.env !== undefined && typeof key === "string" && Object.hasOwn(scope.env, key);
	const view = new Proxy(real, {
		get(target, key, receiver) {
			const scope = currentShardSession();
			if (own(scope, key)) return scope.env?.[key as string];
			return Reflect.get(target, key, receiver);
		},
		has(target, key) {
			return own(currentShardSession(), key) || Reflect.has(target, key);
		},
		set(target, key, value) {
			const scope = currentShardSession();
			if (scope?.env && typeof key === "string") {
				scope.env[key] = String(value);
				return true;
			}
			return Reflect.set(target, key, value);
		},
		deleteProperty(target, key) {
			const scope = currentShardSession();
			if (scope?.env && typeof key === "string") {
				delete scope.env[key];
				return true;
			}
			return Reflect.deleteProperty(target, key);
		},
		ownKeys(target) {
			const scope = currentShardSession();
			return [...new Set([...Reflect.ownKeys(target), ...Object.keys(scope?.env ?? {})])];
		},
		getOwnPropertyDescriptor(target, key) {
			const scope = currentShardSession();
			if (own(scope, key)) {
				return { value: scope.env?.[key as string], writable: true, enumerable: true, configurable: true };
			}
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	});
	process.env = view;
	try {
		Object.defineProperty(Bun, "env", { value: view, configurable: true, writable: true });
	} catch {
		// Bun.env stays the real environment where it cannot be replaced; process.env is the common path.
	}
}
