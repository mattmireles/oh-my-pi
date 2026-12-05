import { currentShardSession, type ShardSessionScope } from "./dirs";

/**
 * A process-wide slot that is a per-session slot inside a sharded engine. Outside a shard session it is
 * one plain value, exactly as a module-level `let` would be. Inside one (see {@link withShardSession}) it
 * is that session's own value, so code written against a process global (the active skills, the agent
 * registry, the job manager pointer) keeps working for each of several sessions in one process without
 * seeing or replacing a sibling's.
 *
 * Session values are weakly held by the session's scope, so a finished session releases them.
 */
export class ScopedGlobal<T> {
	#process: T | undefined;
	readonly #scoped = new WeakMap<ShardSessionScope, { value: T | undefined }>();

	/** The value for the running session, or the process-wide one outside any session. */
	get(): T | undefined {
		const scope = currentShardSession();
		return scope ? this.#scoped.get(scope)?.value : this.#process;
	}

	set(value: T | undefined): void {
		const scope = currentShardSession();
		if (scope) this.#scoped.set(scope, { value });
		else this.#process = value;
	}

	/** The value, created by `create` on first use in the running session (or process). */
	getOrCreate(create: () => T): T {
		const existing = this.get();
		if (existing !== undefined) return existing;
		const created = create();
		this.set(created);
		return created;
	}
}
