import { afterEach, describe, expect, it } from "bun:test";
import { TOOL_OUTPUT_WITHHELD } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import { compact, DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import * as snapcompact from "@oh-my-pi/snapcompact";

// Synthetic sentinels only.
const SENTINEL = "SYNTH_TOK_ALPHA_9F3C21";
const REDACTED = "[REDACTED_SYNTH]";
const NATIVE_BUILTIN_CONTROL = `hf_${"Ij90".repeat(8)}ab`;

const createBoundary = (session: AgentSession): SessionProviderBoundary =>
	new SessionProviderBoundary({
		agent: session.agent,
		sessionManager: session.sessionManager,
		settings: session.settings,
		model: () => session.model,
		localProtocolOptions: () => ({}),
		imageDescriptions: undefined,
		transformContext: messages => messages,
		convertToLlm: (messages, model) => session.convertMessagesToLlm(messages, undefined, model),
		onPayload: undefined,
		onResponse: undefined,
		onSseEvent: undefined,
		obfuscator: () => session.obfuscator,
		runToolCallIds: () => new Set<string>(),
	});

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

	it("projects rotated tool output before compaction and side requests without changing history", async () => {
		kit = new LeanSessionKit();
		let secret = "SYNTH_OLD_6A1";
		const sanitize = (text: string) => text.replaceAll(secret, REDACTED);
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer(sanitize, messages => {
				let changed = false;
				const projected = messages.map(message => {
					if (message.role !== "toolResult") return message;
					let contentChanged = false;
					const content = message.content.map(part => {
						if (part.type !== "text") return part;
						const text = sanitize(part.text);
						if (text === part.text) return part;
						contentChanged = true;
						return { ...part, text };
					});
					if (!contentChanged) return message;
					changed = true;
					return { ...message, content };
				});
				return changed ? projected : messages;
			});
		};
		const { session } = await kit.create({ preloadedPreparedExtensions: prepared(factory, "<replay>") });
		const manager = session.sessionManager;
		const user: AgentMessage = { role: "user", content: `user ${SENTINEL}`, timestamp: 1 };
		const tool: AgentMessage = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "bash",
			content: [{ type: "text", text: `output ${SENTINEL} control` }],
			isError: true,
			timestamp: 2,
		};
		manager.appendMessage(user);
		manager.appendMessage(tool);
		manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
		secret = SENTINEL;
		const branch = manager.getModelBranch();
		const original = manager.getModelBranchView();
		const projectedTool = branch.find(entry => entry.type === "message" && entry.message.role === "toolResult");
		const originalTool = original.find(entry => entry.type === "message" && entry.message.role === "toolResult");
		expect(branch.find(entry => entry.type === "message" && entry.message.role === "user")).toBe(
			original.find(entry => entry.type === "message" && entry.message.role === "user"),
		);
		expect(projectedTool).not.toBe(originalTool);
		expect(projectedTool).toMatchObject({
			message: {
				role: "toolResult",
				isError: true,
				content: [{ type: "text", text: `output ${REDACTED} control` }],
			},
		});
		expect(originalTool).toMatchObject({ message: tool });
		const preparation = prepareCompaction(
			branch,
			{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			session.model,
		);
		expect(preparation).toBeDefined();
		const requests: string[] = [];
		const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			requests.push(String(init?.body));
			return Response.json({ summary: "synthetic summary" });
		};
		await compact(
			{
				...preparation!,
				settings: {
					...preparation!.settings,
					remoteEnabled: true,
					remoteEndpoint: "https://example.invalid/summarize",
				},
			},
			session.model!,
			"synthetic-key",
			undefined,
			undefined,
			{ fetch },
		);
		expect(requests.join("\n")).toContain(`output ${REDACTED} control`);
		expect(requests.join("\n")).not.toContain(`output ${SENTINEL} control`);

		const boundary = createBoundary(session);
		const input = [user, tool];
		const converted = boundary.convertToLlmForSideRequest(input, session.model!);
		expect(converted).toMatchObject([
			{ role: "user", content: `user ${SENTINEL}` },
			{ role: "toolResult", content: [{ type: "text", text: `output ${REDACTED} control` }] },
		]);
		expect(input[1]).toBe(tool);
		const ordinary: AgentMessage[] = [{ ...tool, content: [{ type: "text", text: "ordinary control" }] }];
		expect(manager.projectToolOutputReplay(ordinary)).toBe(ordinary);
	});

	it.each([false, true])("scrubs previous summary and preserved archive with native obfuscation %s", async enabled => {
		kit = new LeanSessionKit();
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer(
				text => text.replaceAll(SENTINEL, REDACTED),
				messages => messages,
			);
		};
		const { session } = await kit.create({
			preloadedPreparedExtensions: prepared(factory, "<replay>"),
			settings: Settings.isolated({ "secrets.enabled": enabled ? "on" : "off" }),
		});
		const manager = session.sessionManager;
		const user: AgentMessage = { role: "user", content: "ordinary user", timestamp: 1 };
		const tool: AgentMessage = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "bash",
			content: [{ type: "text", text: `output ${SENTINEL} ${NATIVE_BUILTIN_CONTROL} ordinary control` }],
			isError: false,
			timestamp: 2,
		};
		manager.appendMessage(user);
		manager.appendMessage(tool);
		manager.appendMessage({ role: "user", content: "later", timestamp: 3 });

		const basePreparation = prepareCompaction(
			manager.getModelBranch(),
			{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			session.model,
		);
		expect(basePreparation).toBeDefined();

		if (enabled) {
			expect(session.obfuscator?.obfuscates()).toBe(true);
		} else {
			expect(session.obfuscator?.obfuscates() ?? false).toBe(false);
		}

		const boundary = createBoundary(session);
		const archive = {
			frames: [],
			totalChars: 10,
			truncatedChars: 0,
			text: `archive ${SENTINEL} ${NATIVE_BUILTIN_CONTROL} ordinary control`,
			textHead: `head ${SENTINEL} ${NATIVE_BUILTIN_CONTROL}`,
			textTail: "plain",
			withoutThinking: {
				summary: `variant ${SENTINEL} ${NATIVE_BUILTIN_CONTROL}`,
				archive: {
					frames: [],
					totalChars: 10,
					truncatedChars: 0,
					text: `nested ${SENTINEL} ${NATIVE_BUILTIN_CONTROL}`,
				},
			},
		};
		const opaque = { signed: SENTINEL, token: NATIVE_BUILTIN_CONTROL };
		const preparation: CompactionPreparation = {
			...basePreparation!,
			previousSummary: `summary ${SENTINEL} ${NATIVE_BUILTIN_CONTROL} ordinary control`,
			previousPreserveData: { [snapcompact.PRESERVE_KEY]: archive, opaque },
		};
		const result = boundary.obfuscateCompactionPreparation(preparation);
		expect(result.previousSummary).toContain(`summary ${REDACTED}`);
		expect(result.previousSummary).toContain("ordinary control");
		expect(result.previousSummary).not.toContain(SENTINEL);
		if (enabled) {
			expect(result.previousSummary).not.toContain(NATIVE_BUILTIN_CONTROL);
		} else {
			expect(result.previousSummary).toContain(NATIVE_BUILTIN_CONTROL);
		}

		const preserved = snapcompact.getPreservedArchive(result.previousPreserveData);
		expect(preserved).toBeDefined();
		expect(result.previousPreserveData?.opaque).toEqual(opaque);
		expect(preserved?.text).toContain(`archive ${REDACTED}`);
		expect(preserved?.text).toContain("ordinary control");
		expect(preserved?.text).not.toContain(SENTINEL);
		expect(preserved?.textHead).toContain(`head ${REDACTED}`);
		expect(preserved?.textHead).not.toContain(SENTINEL);
		expect(preserved?.textTail).toBe("plain");
		expect(preserved?.withoutThinking?.summary).toContain(`variant ${REDACTED}`);
		expect(preserved?.withoutThinking?.summary).not.toContain(SENTINEL);
		expect(preserved?.withoutThinking?.archive.text).toContain(`nested ${REDACTED}`);
		expect(preserved?.withoutThinking?.archive.text).not.toContain(SENTINEL);
		if (enabled) {
			expect(preserved?.text).not.toContain(NATIVE_BUILTIN_CONTROL);
			expect(preserved?.textHead).not.toContain(NATIVE_BUILTIN_CONTROL);
			expect(preserved?.withoutThinking?.summary).not.toContain(NATIVE_BUILTIN_CONTROL);
			expect(preserved?.withoutThinking?.archive.text).not.toContain(NATIVE_BUILTIN_CONTROL);
		} else {
			expect(preserved?.text).toContain(NATIVE_BUILTIN_CONTROL);
			expect(preserved?.textHead).toContain(NATIVE_BUILTIN_CONTROL);
			expect(preserved?.withoutThinking?.summary).toContain(NATIVE_BUILTIN_CONTROL);
			expect(preserved?.withoutThinking?.archive.text).toContain(NATIVE_BUILTIN_CONTROL);
		}
		expect(archive.text).toBe(`archive ${SENTINEL} ${NATIVE_BUILTIN_CONTROL} ordinary control`);
	});

	it("refuses a failed replay projection without leaking its exception", async () => {
		kit = new LeanSessionKit();
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer(
				text => text,
				() => {
					throw new Error(SENTINEL);
				},
			);
		};
		const { session } = await kit.create({ preloadedPreparedExtensions: prepared(factory, "<failure>") });
		expect(() => session.sessionManager.getModelBranch()).toThrow("Tool output replay projection withheld");
		try {
			session.sessionManager.getModelBranch();
		} catch (error) {
			expect(String(error)).not.toContain(SENTINEL);
		}
	});

	it("projects rotated compactionSummary and raw toolResult in session.convertMessagesToLlm after context hook", async () => {
		kit = new LeanSessionKit();
		let secret = "SYNTH_OLD_ROTATE_1";
		const events: string[] = [];
		const sanitize = (text: string) => text.replaceAll(secret, REDACTED);
		const projectReplay = (messages: AgentMessage[]): AgentMessage[] => {
			events.push("replay");
			let changed = false;
			const projected = messages.map(message => {
				if (message.role === "compactionSummary") {
					const summary = sanitize(message.summary);
					if (summary === message.summary) return message;
					changed = true;
					return { ...message, summary };
				}
				if (message.role !== "toolResult") return message;
				let contentChanged = false;
				const content = message.content.map(part => {
					if (part.type !== "text") return part;
					const text = sanitize(part.text);
					if (text === part.text) return part;
					contentChanged = true;
					return { ...part, text };
				});
				if (!contentChanged) return message;
				changed = true;
				return { ...message, content };
			});
			return changed ? projected : messages;
		};
		const factory: ExtensionFactory = pi => {
			pi.registerToolOutputSanitizer(sanitize, projectReplay);
			pi.on("context", event => {
				events.push("context");
				return { messages: event.messages };
			});
		};
		const { session } = await kit.create({
			preloadedPreparedExtensions: prepared(factory, "<boundary-replay>"),
			settings: Settings.isolated({ "secrets.enabled": "off" }),
		});

		const rawSummary = {
			role: "compactionSummary" as const,
			summary: `retried summary ${SENTINEL} ordinary summary control`,
			tokensBefore: 100,
			timestamp: 10,
		};
		const userMessage = {
			role: "user" as const,
			content: `user prose ${SENTINEL} stays intact`,
			timestamp: 11,
		};
		const rawToolResult = {
			role: "toolResult" as const,
			toolCallId: "call-handoff-1",
			toolName: "bash",
			content: [{ type: "text" as const, text: `raw handoff tool ${SENTINEL} ordinary tool control` }],
			details: { opaque: { signed: SENTINEL, id: "opaque-1" } },
			isError: false,
			timestamp: 12,
		};
		const handoffPrompt: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Create handoff" }],
			attribution: "agent",
			timestamp: 13,
		};

		// Rotate secret after summary/tool output were already recorded.
		secret = SENTINEL;
		const input = [rawSummary, userMessage, rawToolResult, handoffPrompt];
		const converted = await session.convertMessagesToLlm(input, undefined, session.model);

		expect(events).toEqual(["context", "replay"]);
		const serialized = JSON.stringify(converted);
		expect(serialized).toContain(`retried summary ${REDACTED} ordinary summary control`);
		expect(serialized).toContain(`raw handoff tool ${REDACTED} ordinary tool control`);
		expect(serialized).toContain(`user prose ${SENTINEL} stays intact`);
		expect(serialized).toContain("call-handoff-1");
		expect(serialized).not.toContain(`retried summary ${SENTINEL}`);
		expect(serialized).not.toContain(`raw handoff tool ${SENTINEL}`);
		// Original in-memory messages remain unmutated.
		expect(rawSummary.summary).toContain(SENTINEL);
		expect(rawToolResult.content[0]!.text).toContain(SENTINEL);
		expect(rawToolResult.details.opaque.signed).toBe(SENTINEL);

		// Late rotation + second projection (idempotence across branch read and convertMessagesToLlm).
		events.length = 0;
		const manager = session.sessionManager;
		const keptId = manager.appendMessage(userMessage);
		manager.appendCompaction(rawSummary.summary, undefined, keptId, rawSummary.tokensBefore);
		manager.appendMessage(rawToolResult);
		const lateSecret = "SYNTH_LATE_ROTATE_2";
		const lateTool = {
			role: "toolResult" as const,
			toolCallId: "call-late-2",
			toolName: "read",
			content: [{ type: "text" as const, text: `late ${lateSecret} control` }],
			isError: false,
			timestamp: 14,
		};
		manager.appendMessage(lateTool);
		const reconstructed = manager.buildSessionContext().messages;
		const storedSummary = reconstructed.find(message => message.role === "compactionSummary");
		expect(storedSummary).toMatchObject({
			role: "compactionSummary",
			summary: rawSummary.summary,
			tokensBefore: rawSummary.tokensBefore,
		});
		const branchMessages = manager.projectToolOutputReplay(reconstructed);
		secret = lateSecret;
		const convertedAfterLate = await session.convertMessagesToLlm(branchMessages, undefined, session.model);
		expect(events).toEqual(["replay", "context", "replay"]);
		const lateSerialized = JSON.stringify(convertedAfterLate);
		expect(lateSerialized).toContain(`late ${REDACTED} control`);
		expect(lateSerialized).not.toContain(lateSecret);
		// Prior redaction stays stable (no double-wrapping).
		expect(lateSerialized).toContain(`raw handoff tool ${REDACTED} ordinary tool control`);
	});
});
