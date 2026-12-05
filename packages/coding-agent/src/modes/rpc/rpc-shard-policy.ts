/**
 * What a shard refuses or switches off, in one place so the wire contract, the session factory and the
 * tests read the same lists. Nothing here imports the engine: the factory and the router both load it.
 */

/** Wire version of the shard envelope and its own commands (`shard_ready.shardProtocol`). 2: fair output, refusals, `generation`. 3: draining (`shard_draining` frame and open code, `shard_retired`), closed-while-opening answers for held frames. */
export const SHARD_PROTOCOL = 3;

/**
 * Session commands the shard answers itself with `code: "unsupported_in_shard"` instead of running them:
 * each would change state every session of the process shares.
 */
export const SHARD_REFUSED_COMMANDS: Readonly<Record<string, string>> = {
	login:
		"Signing in changes the credential store shared by every session of this shard. Sign in through a dedicated process and start a new generation.",
	logout:
		"Signing out changes the credential store shared by every session of this shard. Do it through a dedicated process and start a new generation.",
	live_start: "Voice uses the process's one audio device, which a shard cannot share between chats.",
	live_connect: "Voice uses the process's one audio device, which a shard cannot share between chats.",
	dictation_start: "Dictation uses the process's one audio device, which a shard cannot share between chats.",
};

/**
 * Features a shard session runs without, as `settings` it cannot override. Each keeps process-wide state
 * a sibling would see (browser tabs by name, one debug-session map, language servers and file caches per
 * cwd, one audio device); a model asking for the tool gets the engine's ordinary "no such tool" error.
 */
export const SHARD_DISABLED_FEATURES: Readonly<Record<string, boolean>> = {
	"browser.enabled": false,
	"debug.enabled": false,
	"lsp.enabled": false,
	"stt.enabled": false,
};
