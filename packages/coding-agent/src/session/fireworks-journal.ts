/**
 * What the transcript keeps about each request on the pinned Fireworks Ultra-fast route, so that Borg can count
 * attempts, failures included, and later match them with a bill.
 *
 * The records are custom entries, which no model context, message list or token count reads. `sent` is on disk before
 * the request leaves, `ended` says what came of it, `unsent` takes back a `sent` whose request stayed here after all,
 * and `turn` closes the run. A fork or a branch copies them verbatim: `turn`, `step` and `attempt` together name one
 * request wherever its copies end up.
 *
 * Numbers, times and fixed words only: nothing the owner, a tool or the vendor wrote, and no key.
 *
 * Reader: `apps/cli/src/usage/fireworks.ts` in Borg. Changing a field's meaning takes a new `v`.
 */
import type { FireworksUltraFastAttempt } from "@oh-my-pi/pi-ai/fireworks-ultrafast";
import type { SessionEntry } from "./session-entries";

export const FIREWORKS_JOURNAL_TYPE = "fireworks_ultrafast";

interface FireworksJournalKey {
	v: 1;
	/** Random id of the run that sent the request. */
	turn: string;
}

/** Names one request: the step in its turn and the try at that step, both from 1. The route tries once. */
interface FireworksRequestKey extends FireworksJournalKey {
	step: number;
	attempt: number;
}

export type FireworksJournalRecord =
	| (FireworksRequestKey & {
			event: "sent";
			/** When it was sent, ISO UTC. */
			at: string;
			/** When its turn began, ISO UTC. */
			turnAt: string;
			/** Row id of the stored login that pays for it. */
			credentialId: number;
	  })
	| (FireworksRequestKey & { event: "ended" } & FireworksUltraFastAttempt)
	| (FireworksRequestKey & { event: "unsent" })
	| (FireworksJournalKey & {
			event: "turn";
			/** The number of its last step, also when that one's request stayed here. */
			steps: number;
			/** From its start to its end on the monotonic clock, tools included. */
			elapsedMs: number;
	  });

export function isFireworksJournalEntry(entry: SessionEntry): boolean {
	return entry.type === "custom" && entry.customType === FIREWORKS_JOURNAL_TYPE;
}
