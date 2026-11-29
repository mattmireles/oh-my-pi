import type { AgentEvent } from "@oh-my-pi/pi-agent-core";

// Keep journal identity out of model inputs and message content. SessionManager persists it
// on the enclosing entry; RPC projects it onto messages only at the transport boundary.
const identities = new WeakMap<object, string>();

export function rememberSessionMessage<T extends object>(message: T, id: string): T {
	identities.set(message, id);
	return message;
}

export function sessionMessageIdentity(message: object): string | undefined {
	return identities.get(message);
}

/** Carries the journal ID across display-only object copies without exposing metadata to providers. */
export function copySessionMessageIdentity<T extends object>(original: object, copy: T): T {
	const id = sessionMessageIdentity(original);
	return id ? rememberSessionMessage(copy, id) : copy;
}
export function rpcSessionMessage<T extends object>(message: T): T & { sessionMessageId?: string } {
	const sessionMessageId = identities.get(message);
	return sessionMessageId === undefined ? message : { ...message, sessionMessageId };
}

/** Binds copy-on-update messages to the same durable identity, including nested message lifecycles. */
export class SessionMessageLifecycles {
	#open: string[] = [];

	observe(event: AgentEvent): void {
		if (event.type === "agent_end") this.#open.length = 0;
		if (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end") return;
		if (event.type === "message_start" || !this.#open.length) {
			this.#open.push(identities.get(event.message) ?? crypto.randomUUID());
		}
		const id = this.#open[this.#open.length - 1];
		rememberSessionMessage(event.message, id);
		if (event.type === "message_end") this.#open.pop();
	}
}
