import type { ProviderInputTransformation } from "../types";

/**
 * A provider that reports a rewrite of the replayed history repeats the whole cumulative list on every
 * response, and each response becomes its own assistant message. One transcript measured 108,672 reported
 * entries over 1,037 messages and only 808 distinct records (14.8 MB of its 40 MB). The list is diagnostic,
 * so every message can share one object per distinct record instead of holding its own copy.
 */
const MAX_INTERNED_RECORDS = 8192;
const interned = new Map<string, ProviderInputTransformation>();

/** The shared object for a record equal to `record` (same keys, order and values); `record` itself on first sight. */
export function internInputTransformation(record: ProviderInputTransformation): ProviderInputTransformation {
	const key = JSON.stringify(record);
	const shared = interned.get(key);
	if (shared !== undefined) return shared;
	// A bound on a process that outlives many transcripts; a cleared table only loses sharing, never a record.
	if (interned.size >= MAX_INTERNED_RECORDS) interned.clear();
	interned.set(key, record);
	return record;
}

/** `list` with each record replaced by its shared equal, in place. Returns `list`. */
export function internInputTransformations(list: ProviderInputTransformation[]): ProviderInputTransformation[] {
	for (let i = 0; i < list.length; i++) list[i] = internInputTransformation(list[i]);
	return list;
}
