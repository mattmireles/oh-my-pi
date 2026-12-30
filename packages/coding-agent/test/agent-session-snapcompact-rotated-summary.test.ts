import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const ROTATED = "SYNTH_ROTATED_92C1";
const MASKED = "[SYNTH_MASKED]";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
	"projects a rotated previous summary before snapcompact with native obfuscation %s",
	async enabled => {
		const kit = new LeanSessionKit();
		try {
			let current = "SYNTH_OLD_42A";
			const sanitize = (text: string) => text.replaceAll(current, MASKED);
			const factory: ExtensionFactory = pi => {
				pi.registerToolOutputSanitizer(sanitize, messages => messages);
			};
			const manager = SessionManager.inMemory();
			const kept = manager.appendMessage({ role: "user", content: "Earlier question", timestamp: 1 });
			manager.appendCompaction(`earlier summary ${ROTATED} ordinary control`, undefined, kept, 1000);
			for (let i = 0; i < 40; i++) {
				manager.appendMessage({
					role: "user",
					content: `question ${i} ${"ordinary words ".repeat(100)}`,
					timestamp: i + 2,
				});
				manager.appendMessage(createAssistantMessage(`answer ${i} ${"ordinary words ".repeat(100)}`));
			}
			const { session } = await kit.create({
				sessionManager: manager,
				preloadedPreparedExtensions: [{ path: "<rotation>", resolvedPath: "<rotation>", factory, error: null }],
				settings: Settings.isolated({
					"secrets.enabled": enabled ? "on" : "off",
					"compaction.keepRecentTokens": 100,
				}),
			});
			current = ROTATED;
			const realCompact = snapcompact.compact;
			const rendered: snapcompact.CompactionResult[] = [];
			vi.spyOn(snapcompact, "compact").mockImplementation(async (...args) => {
				const result = await realCompact(...args);
				rendered.push(result);
				return result;
			});
			const scan = vi.spyOn(snapcompact, "resolveShapeAndScan");
			await session.compact(undefined, { mode: "snapcompact" });
			expect(scan.mock.calls[0]![0]).toContain(MASKED);
			expect(scan.mock.calls[0]![0]).not.toContain(ROTATED);
			expect(rendered.length).toBeGreaterThan(0);
			for (const result of rendered) {
				const archive = snapcompact.getPreservedArchive(result.preserveData)!;
				const text = snapcompact.archiveSourceText(archive);
				expect(text).toContain(`earlier summary ${MASKED} ordinary control`);
				expect(text).not.toContain(ROTATED);
			}
			const previous = manager.getBranch().find(entry => entry.type === "compaction");
			expect(previous?.type === "compaction" && previous.summary).toContain(ROTATED);
		} finally {
			await kit[Symbol.asyncDispose]();
		}
	},
);
