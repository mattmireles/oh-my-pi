import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import {
	matchesAllowedProvider,
	resolveModelOverrideWithAuthFallback,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { resolveOfflineSubagentAllowedProvider } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

afterEach(() => {
	vi.restoreAllMocks();
});

function makeModel(provider: string, id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	} as ModelSpec<Api>);
}

describe("offline cross-provider subagent pin resolution", () => {
	it("returns undefined when offline mode is disabled", () => {
		expect(
			resolveOfflineSubagentAllowedProvider({
				offline: false,
				parentOfflineProvider: "anthropic",
				hasPerCallModelGrants: false,
				agentSource: "project",
				agentModel: ["lunaroute/deepseek-4.1-flash"],
				modelOverride: undefined,
			}),
		).toBeUndefined();
	});

	it("unlocks explicit perCallModelGrants under offline mode (assertPerCallModelApproved gates dispatch)", () => {
		const allowed = resolveOfflineSubagentAllowedProvider({
			offline: true,
			parentOfflineProvider: "anthropic",
			hasPerCallModelGrants: true,
			agentSource: "user",
			agentModel: ["lunaroute/deepseek-4.1-flash"],
			modelOverride: ["lunaroute/deepseek-4.1-flash"],
		});
		expect(allowed).toBeUndefined();
	});

	it("restricts user-level and bundled pinned agents strictly to their pinned provider (no parent fallback)", () => {
		for (const source of ["user", "bundled"] as const) {
			const allowed = resolveOfflineSubagentAllowedProvider({
				offline: true,
				parentOfflineProvider: "anthropic",
				hasPerCallModelGrants: false,
				agentSource: source,
				agentModel: ["lunaroute/deepseek-4.1-flash", "lunaroute/glm-5.3-flash"],
				modelOverride: ["lunaroute/deepseek-4.1-flash", "lunaroute/glm-5.3-flash"],
			});
			expect(allowed).toEqual(new Set(["lunaroute"]));
			expect(matchesAllowedProvider("lunaroute", allowed)).toBe(true);
			expect(matchesAllowedProvider("LunaRoute", allowed)).toBe(true);
			expect(matchesAllowedProvider("anthropic", allowed)).toBe(false);
		}
	});

	it("works end-to-end with resolveEffectiveSubagentPolicy forwarding agent.model as modelOverride", async () => {
		const settings = Settings.isolated();
		const agent: AgentDefinition = {
			name: "research-browser",
			description: "Drives Gemini Deep Research",
			systemPrompt: "Drive browser.",
			source: "user",
			model: ["lunaroute/deepseek-4.1-flash"],
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const mockSession = {
			cwd: process.cwd(),
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			getPlanModeState: () => undefined,
			getActiveModelString: () => "anthropic/claude-opus-5-5",
		} as unknown as ToolSession;

		const policy = await resolveEffectiveSubagentPolicy({
			agent: "research-browser",
			assignment: "Check status.",
			invocationKind: "task",
			session: mockSession,
		});
		// Production path always forwards agent.model through policy.modelOverride.
		expect(policy.modelOverride).toEqual(["lunaroute/deepseek-4.1-flash"]);

		const allowed = resolveOfflineSubagentAllowedProvider({
			offline: true,
			parentOfflineProvider: "anthropic",
			hasPerCallModelGrants: Boolean(policy.perCallModelGrants),
			agentSource: policy.agent.source,
			agentModel: policy.agent.model,
			modelOverride: policy.modelOverride,
		});
		expect(allowed).toEqual(new Set(["lunaroute"]));
	});

	it("blocks external/project modelOverride attempting to escape agent frontmatter pin", () => {
		const allowed = resolveOfflineSubagentAllowedProvider({
			offline: true,
			parentOfflineProvider: "anthropic",
			hasPerCallModelGrants: false,
			agentSource: "user",
			agentModel: ["lunaroute/deepseek-4.1-flash"],
			modelOverride: ["openai-codex/gpt-6.2-sol"],
		});
		expect(allowed).toBe("anthropic");
	});

	it("keeps project-level agents, pi/* roles, and malformed/wildcard pins locked to parent provider", () => {
		const cases: Array<Parameters<typeof resolveOfflineSubagentAllowedProvider>[0]> = [
			{
				offline: true,
				parentOfflineProvider: "anthropic",
				hasPerCallModelGrants: false,
				agentSource: "project",
				agentModel: ["lunaroute/deepseek-4.1-flash"],
				modelOverride: undefined,
			},
			{
				offline: true,
				parentOfflineProvider: "anthropic",
				hasPerCallModelGrants: false,
				agentSource: "user",
				agentModel: ["pi/smol"],
				modelOverride: undefined,
			},
			{
				offline: true,
				parentOfflineProvider: "anthropic",
				hasPerCallModelGrants: false,
				agentSource: "user",
				agentModel: ["lunaroute/*", "*/foo", "lunaroute/"],
				modelOverride: undefined,
			},
		];
		for (const input of cases) {
			expect(resolveOfflineSubagentAllowedProvider(input)).toBe("anthropic");
		}
		expect(
			resolveOfflineSubagentAllowedProvider({
				offline: true,
				parentOfflineProvider: null,
				hasPerCallModelGrants: false,
				agentSource: "project",
				agentModel: ["lunaroute/deepseek-4.1-flash"],
				modelOverride: undefined,
			}),
		).toBeNull();
	});

	it("fails closed without falling back to Anthropic Opus when pinned lunaroute model is missing or unauthenticated", async () => {
		const opus = makeModel("anthropic", "claude-opus-5-5");
		const deepseek = makeModel("lunaroute", "deepseek-4.1-flash");
		const allowed = resolveOfflineSubagentAllowedProvider({
			offline: true,
			parentOfflineProvider: "anthropic",
			hasPerCallModelGrants: false,
			agentSource: "user",
			agentModel: ["lunaroute/deepseek-4.1-flash"],
			modelOverride: ["lunaroute/deepseek-4.1-flash"],
		});

		// Case 1: lunaroute model missing from registry -> undefined (never falls back to Opus).
		const missingRegistry = {
			getAvailable: () => [opus],
			getApiKey: async () => "anthropic-oauth",
		};
		const missing = await resolveModelOverrideWithAuthFallback(
			["lunaroute/deepseek-4.1-flash"],
			"anthropic/claude-opus-5-5",
			missingRegistry,
			undefined,
			undefined,
			{ allowedProvider: allowed },
		);
		expect(missing.model).toBeUndefined();

		// Case 2: lunaroute present and authenticated -> resolves to lunaroute/deepseek-4.1-flash.
		const authedRegistry = {
			getAvailable: () => [opus, deepseek],
			getApiKey: async () => "lr-key",
		};
		const resolved = await resolveModelOverrideWithAuthFallback(
			["lunaroute/deepseek-4.1-flash"],
			"anthropic/claude-opus-5-5",
			authedRegistry,
			undefined,
			undefined,
			{ allowedProvider: allowed },
		);
		expect(resolved.model?.provider).toBe("lunaroute");
		expect(resolved.model?.id).toBe("deepseek-4.1-flash");

		// Case 3: frontmatter pin with missing lunaroute auth never falls back to Anthropic Opus.
		const unauthedRegistry = {
			getAvailable: () => [opus, deepseek],
			getApiKey: async (m: Model<Api>) => (m.provider === "anthropic" ? "anthropic-oauth" : undefined),
		};
		const frontmatterUnauthed = await resolveModelOverrideWithAuthFallback(
			["lunaroute/deepseek-4.1-flash"],
			"anthropic/claude-opus-5-5",
			unauthedRegistry,
			undefined,
			undefined,
			{ allowedProvider: allowed },
		);
		expect(frontmatterUnauthed.model?.provider).toBe("lunaroute");
		expect(frontmatterUnauthed.authFallbackUsed).toBe(false);

		// Case 4: exactOnly auth failure never falls back to parentActiveModelPattern.
		const exactRes = await resolveModelOverrideWithAuthFallback(
			["lunaroute/deepseek-4.1-flash"],
			"anthropic/claude-opus-5-5",
			unauthedRegistry,
			undefined,
			undefined,
			{ exactOnly: true },
		);
		expect(exactRes.model?.provider).toBe("lunaroute");
		expect(exactRes.authFallbackUsed).toBe(false);

		// Case 5: narrowed modelOverride on a multi-provider frontmatter narrows allowed providers strictly.
		const narrowed = resolveOfflineSubagentAllowedProvider({
			offline: true,
			parentOfflineProvider: "anthropic",
			hasPerCallModelGrants: false,
			agentSource: "user",
			agentModel: ["lunaroute/deepseek-4.1-flash", "anthropic/claude-haiku-5-5"],
			modelOverride: ["lunaroute/deepseek-4.1-flash"],
		});
		expect(narrowed).toEqual(new Set(["lunaroute"]));
	});
});
