import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SpotlightRanker } from "@oh-my-pi/pi-coding-agent/session/compaction";
import type { SpotlightReply, SpotlightRequest } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SHAKE_DELTA_TYPE } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { TempDir } from "@oh-my-pi/pi-utils";

// Synthetic sentinel split across parts so no literal secret sits in one chunk.
const PART_A = "SYNTH_ROT_";
const PART_B = "OMEGA_7D4A19_TOKEN_VALUE";
const SENTINEL = `${PART_A}${PART_B}`;
// Deliberately different length from SENTINEL to prove digest hashing uses raw getModelBranchView().
const REDACTED_LONGER = "[REDACTED_BY_ROTATED_SECRET_POLICY_LEN_DIFF_0001]";

const usage: Usage = {
	input: 16,
	output: 8,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 24,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider} test model to exist`);
	return model;
}

const SONNET = bundled("anthropic", "claude-sonnet-4-5");

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: SONNET.api,
		provider: SONNET.provider,
		model: SONNET.id,
		stopReason: "stop",
		usage,
		timestamp: Date.now(),
		...extra,
	};
}

const userText = (text: string, timestamp = Date.now()): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

function toolResultText(msg: ToolResultMessage): string {
	return msg.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

function redactText(text: string): string {
	return text.replaceAll(SENTINEL, REDACTED_LONGER);
}

function redactMessages(messages: AgentMessage[]): AgentMessage[] {
	return messages.map(message => {
		if (message.role !== "toolResult") return message;
		let changed = false;
		const content = message.content.map(part => {
			if (part.type !== "text") return part;
			const next = redactText(part.text);
			if (next !== part.text) {
				changed = true;
				return { ...part, text: next };
			}
			return part;
		});
		return changed ? { ...message, content } : message;
	});
}

describe("shake replay projection", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-shake-replay-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({ initialState: { model: SONNET, systemPrompt: ["Test"], tools: [], messages: [] } });
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.autoContinue": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
	});

	afterEach(async () => {
		await session.dispose();
		authStorage.close();
		try {
			await tempDir.remove();
		} catch {}
	});

	function seedToolResult(rawText: string): string {
		const toolCallId = `call_bash_${Math.random().toString(36).slice(2)}`;
		sessionManager.appendMessage(userText("run command", Date.now() - 3));
		sessionManager.appendMessage(
			assistant(
				[
					{ type: "text", text: "running" },
					{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo output" } },
				],
				{ stopReason: "toolUse", timestamp: Date.now() - 2 },
			),
		);
		const id = sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName: "bash",
			content: [{ type: "text", text: rawText }],
			isError: false,
			timestamp: Date.now() - 1,
		});
		sessionManager.appendMessage(userText(`newer context\n${"tail ".repeat(4_000)}`, Date.now() + 2));
		return id;
	}

	function installRotatedSecretSanitizer(): void {
		sessionManager.setToolOutputSanitizer(() => redactText);
		sessionManager.setToolOutputReplaySanitizer(() => redactMessages);
	}

	it("reduces tool result when a rotated length-changing secret projection is active", async () => {
		const rawText = `head:${SENTINEL}\n${"payload ".repeat(600)}\ntail:${SENTINEL}`;
		const entryId = seedToolResult(rawText);
		installRotatedSecretSanitizer();

		const result = await session.shake("elide", { toolResultsOnly: true });
		expect(result.toolResultsDropped + (result.toolResultsCompacted ?? 0)).toBeGreaterThan(0);
		expect(result.tokensFreed).toBeGreaterThan(0);
		expect(result.artifactId).toBeDefined();

		// Local saved artifact must be scrubbed by the sink sanitizer.
		const artifactPath = await sessionManager.getArtifactPath(result.artifactId!);
		expect(artifactPath).not.toBeNull();
		const artifactText = fs.readFileSync(artifactPath!, "utf8");
		expect(artifactText).not.toContain(SENTINEL);
		expect(artifactText).toContain(REDACTED_LONGER);

		// Persisted delta must not contain the raw sentinel or raw payload body.
		const deltaEntries = sessionManager
			.getBranchView()
			.filter(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE);
		expect(deltaEntries.length).toBe(1);
		const serializedDelta = JSON.stringify(deltaEntries[0]);
		expect(serializedDelta).not.toContain(SENTINEL);

		// Both getModelBranchView() (delta replay target) and getModelBranch() must show the reduced result.
		const viewEntry = sessionManager.getModelBranchView().find(entry => entry.id === entryId);
		expect(viewEntry?.type).toBe("message");
		if (viewEntry?.type === "message" && viewEntry.message.role === "toolResult") {
			const reducedText = toolResultText(viewEntry.message);
			expect(reducedText.length).toBeLessThan(rawText.length);
			expect(reducedText).not.toContain(SENTINEL);
		} else {
			throw new Error("Expected reduced toolResult entry in modelBranchView");
		}

		const projectedEntry = sessionManager.getModelBranch().find(entry => entry.id === entryId);
		expect(projectedEntry?.type).toBe("message");
		if (projectedEntry?.type === "message" && projectedEntry.message.role === "toolResult") {
			const reducedProjected = toolResultText(projectedEntry.message);
			expect(reducedProjected.length).toBeLessThan(rawText.length);
			expect(reducedProjected).not.toContain(SENTINEL);
		} else {
			throw new Error("Expected reduced toolResult entry in modelBranch");
		}

		// Original transcript entry remains intact.
		const rawEntry = sessionManager.getBranchView().find(entry => entry.id === entryId);
		expect(rawEntry?.type).toBe("message");
		if (rawEntry?.type === "message" && rawEntry.message.role === "toolResult") {
			expect(toolResultText(rawEntry.message)).toBe(rawText);
		} else {
			throw new Error("Expected original toolResult entry in branchView");
		}
	});

	it("keeps Spotlight ranking requests replay-projected while hashing deltas from modelBranchView", async () => {
		const rawText = `head:${SENTINEL}\n${"payload ".repeat(600)}\ntail:${SENTINEL}`;
		const entryId = seedToolResult(rawText);
		installRotatedSecretSanitizer();

		const capturedRequests: SpotlightRequest[] = [];
		const spotlightClient = {
			async rank(request: SpotlightRequest): Promise<SpotlightReply> {
				capturedRequests.push(request);
				return {
					scores: {
						state: request.items.map(() => 0.1),
						...(request.questions.followup ? { followup: request.items.map(() => 0.1) } : {}),
					},
					inputTokens: 10,
					costUsd: 0,
					ms: 1,
					requestId: null,
				};
			},
		} satisfies SpotlightRanker;

		const result = await session.shake("elide", {
			toolResultsOnly: true,
			useSpotlight: true,
			spotlightClient,
		});

		expect(capturedRequests.length).toBe(1);
		const serializedRequest = JSON.stringify(capturedRequests[0]);
		expect(serializedRequest).not.toContain(SENTINEL);
		expect(serializedRequest).toContain(REDACTED_LONGER);

		expect(result.toolResultsDropped + (result.toolResultsCompacted ?? 0)).toBeGreaterThan(0);
		const viewEntry = sessionManager.getModelBranchView().find(entry => entry.id === entryId);
		expect(viewEntry?.type).toBe("message");
		if (viewEntry?.type === "message" && viewEntry.message.role === "toolResult") {
			expect(toolResultText(viewEntry.message).length).toBeLessThan(rawText.length);
			expect(toolResultText(viewEntry.message)).not.toContain(SENTINEL);
		} else {
			throw new Error("Expected reduced toolResult entry in modelBranchView");
		}
	});
});
