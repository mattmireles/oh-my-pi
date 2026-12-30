import { afterEach, describe, expect, it } from "bun:test";
import { TOOL_OUTPUT_WITHHELD } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// Synthetic sentinels only.
const SENTINEL = "SYNTH_TOK_ALPHA_9F3C21";
const REDACTED = "[REDACTED_SYNTH]";

const prepared = (factory: ExtensionFactory, label: string): PreparedExtension[] => [
	{ path: label, resolvedPath: label, factory, error: null },
];

describe("session tool-output sanitizer composition", () => {
	let kit: LeanSessionKit | undefined;

	afterEach(async () => {
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	it("is undefined when there are no secrets and no extension sanitizer, so default sinks stay unbuffered", async () => {
		kit = new LeanSessionKit();
		const { session } = await kit.create();
		expect(session.sessionManager.getToolOutputSanitizer()).toBeUndefined();
	});

	it("redacts through the registered sanitizer and is idempotent on already-redacted text", async () => {
		kit = new LeanSessionKit();
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer(text => text.split(SENTINEL).join(REDACTED));
		};
		const { session } = await kit.create({ preloadedPreparedExtensions: prepared(factory, "<redactor>") });
		const sanitize = session.sessionManager.getToolOutputSanitizer();
		expect(sanitize).toBeDefined();
		const once = sanitize!(`before ${SENTINEL} after`);
		expect(once).toBe(`before ${REDACTED} after`);
		expect(sanitize!(once)).toBe(once);
	});

	it("withholds the whole text when a sanitizer throws, without echoing the failure", async () => {
		kit = new LeanSessionKit();
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer(() => {
				throw new Error(`boom ${SENTINEL}`);
			});
		};
		const { session } = await kit.create({ preloadedPreparedExtensions: prepared(factory, "<thrower>") });
		const sanitize = session.sessionManager.getToolOutputSanitizer();
		const out = sanitize!(`raw ${SENTINEL}`);
		expect(out).toBe(TOOL_OUTPUT_WITHHELD);
		expect(out).not.toContain(SENTINEL);
	});

	it("withholds the whole text when a sanitizer returns a non-string", async () => {
		kit = new LeanSessionKit();
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer((() => 42) as unknown as (text: string) => string);
		};
		const { session } = await kit.create({ preloadedPreparedExtensions: prepared(factory, "<non-string>") });
		const sanitize = session.sessionManager.getToolOutputSanitizer();
		expect(sanitize!(`raw ${SENTINEL}`)).toBe(TOOL_OUTPUT_WITHHELD);
	});
});
