/**
 * Live key lookup, request permits, and usage journaling for the pinned Fireworks Ultra-fast route.
 *
 * Fireworks Ultra-fast works as a regular pay-per-token model once selected in the chat, with three strict
 * invariants enforced here and in `packages/ai/src/fireworks-ultrafast.ts`:
 * - only a single stored login key under `OMP_NO_AMBIENT_KEYS=1` may sign a request;
 * - right before each HTTP send (even after a held `before_agent_start` hook), the route, session id, and
 *   live credential store are re-checked so a disconnect or model switch sends zero requests;
 * - every sent, unsent, and completed/failed attempt is journaled as a `fireworks_ultrafast` v1 custom entry
 *   carrying `credentialId`, which Borg reconciles into Settings › Usage.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
	type FireworksUltraFastAttempt,
	type FireworksUltraFastPermit,
	FireworksUltraFastRefusal,
} from "@oh-my-pi/pi-ai/fireworks-ultrafast";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	FIREWORKS_ULTRAFAST_PROVIDER,
	fireworksUltraFastModel,
	isFireworksUltraFastRoute,
} from "@oh-my-pi/pi-catalog/fireworks-ultrafast";
import { isAmbientKeyLockEnv, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import type { FireworksJournalRecord } from "./fireworks-journal";

/** `get_state.fireworksUltraFast`: this engine supports the pinned Fireworks Ultra-fast route. */
export const FIREWORKS_ULTRAFAST_CAPABILITY = 1;

export const FIREWORKS_EFFORT_REASON =
	"Fireworks Ultra-fast runs at its default or at high reasoning effort. Pick one of those, or another model.";
const KEY_UNAVAILABLE =
	"No single stored Fireworks login key is available for this request. Check Settings › Accounts. Nothing was sent.";
const ROUTE_CHANGED =
	"This chat left Fireworks Ultra-fast before the request was sent. Nothing was sent.";
const JOURNAL_FAILED =
	"Could not record this Fireworks Ultra-fast request before sending. Nothing was sent.";

export interface FireworksUltraFastHost {
	model(): Model | undefined;
	/** The transcript id, as `get_state.sessionId` reports it. */
	sessionId(): string;
	authStorage(): Pick<AuthStorage, "credentials" | "keys">;
	/** Whether this binding belongs to the owner main session (never a subagent/child). */
	isMainSession(): boolean;
	/** Whether settings turn the provider off. */
	providerDisabled(): boolean;
	/** Adds a record to the transcript; one that has a file holds it on return. */
	journal(record: FireworksJournalRecord): void;
}

interface Turn {
	id: string;
	sessionId: string;
	at: string;
	startedAt: number;
	steps: number;
}

/**
 * Whether the route takes `level` as it is: no level or `inherit` (Fireworks default), or an effort proven on it.
 */
export function isFireworksEffort(level: ConfiguredThinkingLevel | undefined): boolean {
	return (
		level === undefined ||
		level === "inherit" ||
		fireworksUltraFastModel().thinking?.efforts.includes(level as Effort) === true
	);
}

export class FireworksUltraFastBinding {
	readonly #host: FireworksUltraFastHost;
	#turn: Turn | undefined;

	constructor(host: FireworksUltraFastHost) {
		this.#host = host;
	}

	/** Whether the session's active model is the pinned Fireworks Ultra-fast route. */
	get onRoute(): boolean {
		return isFireworksUltraFastRoute(this.#host.model());
	}

	/** Whether `get_available_models` should list the pinned route (mirrors `readKey()` without reloading). */
	canOffer(): boolean {
		if (!this.#host.isMainSession() || !isAmbientKeyLockEnv() || this.#host.providerDisabled()) return false;
		const auth = this.#host.authStorage();
		const rows = auth.credentials.list(FIREWORKS_ULTRAFAST_PROVIDER).filter(row => row.disabledCause === null);
		const row = rows.length === 1 ? rows[0] : undefined;
		return (
			row?.credential.type === "api_key" &&
			row.credential.source === "login" &&
			Boolean(row.credential.key) &&
			auth.keys.source(FIREWORKS_ULTRAFAST_PROVIDER)?.kind === "api_key"
		);
	}

	/**
	 * Reads the single stored login key fresh from the credential store, rejecting ambient, runtime, `models.yml`,
	 * disabled-provider, missing, or ambiguous multi-row credentials.
	 */
	async readKey(): Promise<{ key: string; credentialId: number }> {
		const auth = this.#host.authStorage();
		try {
			await auth.credentials.reload();
		} catch {
			throw new FireworksUltraFastRefusal(KEY_UNAVAILABLE);
		}
		const rows = auth.credentials.list(FIREWORKS_ULTRAFAST_PROVIDER).filter(row => row.disabledCause === null);
		const row = rows.length === 1 ? rows[0] : undefined;
		const credential = row?.credential;
		if (
			!row ||
			!isAmbientKeyLockEnv() ||
			this.#host.providerDisabled() ||
			credential?.type !== "api_key" ||
			credential.source !== "login" ||
			!credential.key ||
			auth.keys.source(FIREWORKS_ULTRAFAST_PROVIDER)?.kind !== "api_key"
		) {
			throw new FireworksUltraFastRefusal(KEY_UNAVAILABLE);
		}
		return { key: credential.key, credentialId: row.id };
	}

	/**
	 * Issues a single-attempt permit bound to the live route and session id. `readKey` and `spend` re-verify both
	 * right before the HTTP request leaves so a disconnect, model switch, or transcript change sends nothing.
	 */
	permit(): FireworksUltraFastPermit | undefined {
		if (!this.#host.isMainSession() || !this.onRoute) return undefined;
		const sessionId = this.#host.sessionId();
		let credentialId: number | undefined;
		let request: { v: 1; turn: string; step: number; attempt: number } | undefined;
		const requireLive = (): void => {
			if (!this.#host.isMainSession() || !this.onRoute || this.#host.sessionId() !== sessionId) {
				throw new FireworksUltraFastRefusal(ROUTE_CHANGED);
			}
		};
		const unsent = (): void => {
			if (request) this.#journal(sessionId, { ...request, event: "unsent" });
		};
		return {
			readKey: async () => {
				requireLive();
				const live = await this.readKey();
				requireLive();
				credentialId = live.credentialId;
				return live.key;
			},
			spend: () => {
				requireLive();
				if (credentialId === undefined) throw new FireworksUltraFastRefusal(KEY_UNAVAILABLE);
				const createdTurn = !this.#turn || this.#turn.sessionId !== sessionId;
				const turn = createdTurn ? this.#newTurn(sessionId) : this.#turn!;
				const nextStep = turn.steps + 1;
				const candidate = { v: 1, turn: turn.id, step: nextStep, attempt: 1 };
				if (
					!this.#journal(
						sessionId,
						{
							...candidate,
							event: "sent",
							at: new Date().toISOString(),
							turnAt: turn.at,
							credentialId,
						},
						true,
					)
				) {
					throw new FireworksUltraFastRefusal(JOURNAL_FAILED);
				}
				turn.steps = nextStep;
				this.#turn = turn;
				request = candidate;
				try {
					requireLive();
				} catch (error) {
					unsent();
					throw error;
				}
			},
			unsent,
			ended: (attempt: FireworksUltraFastAttempt) => {
				if (request) this.#journal(sessionId, { ...request, event: "ended", ...attempt });
			},
		};
	}

	#journal(sessionId: string, record: FireworksJournalRecord, required: boolean = false): boolean {
		// Never write an entry into a different transcript after a branch or session switch.
		if (this.#host.sessionId() !== sessionId) return false;
		try {
			this.#host.journal(record);
			return true;
		} catch (error) {
			const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
			logger.warn("Fireworks request record failed", { event: record.event, code });
			if (required) throw new FireworksUltraFastRefusal(JOURNAL_FAILED);
			return false;
		}
	}

	#newTurn(sessionId: string = this.#host.sessionId()): Turn {
		return {
			id: crypto.randomUUID(),
			sessionId,
			at: new Date().toISOString(),
			startedAt: performance.now(),
			steps: 0,
		};
	}

	/** Opens a turn record when a run starts on the pinned route. */
	beginRun(): void {
		this.#turn = this.onRoute ? this.#newTurn() : undefined;
	}

	/** Writes the open turn's closing summary once, if at least one step was sent. */
	closeTurn(): void {
		const turn = this.#turn;
		this.#turn = undefined;
		if (!turn || turn.steps === 0) return;
		this.#journal(turn.sessionId, {
			v: 1,
			event: "turn",
			turn: turn.id,
			steps: turn.steps,
			elapsedMs: Math.round(performance.now() - turn.startedAt),
		});
	}

	/** Opens a compaction scope on the pinned route, closing its turn only if compaction started it. */
	beginCompaction(): { permit: () => FireworksUltraFastPermit | undefined; finish: () => void } | undefined {
		if (!this.#host.isMainSession() || !this.onRoute) return undefined;
		const hadTurn = this.#turn !== undefined && this.#turn.sessionId === this.#host.sessionId();
		return {
			permit: () => this.permit(),
			finish: () => {
				if (!hadTurn) this.closeTurn();
			},
		};
	}

	/** Closes the active turn when the agent run ends. */
	endRun(): void {
		this.closeTurn();
	}
}
