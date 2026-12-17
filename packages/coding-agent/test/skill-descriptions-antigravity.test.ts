import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import {
	createSkillDescriptionCompressor,
	RoutingHintCatalog,
	SkillDescriptionStore,
	type SkillDescriptionCompressor,
} from "../src/extensibility/skill-descriptions";

function makeModel(provider: string, id: string, api: Api): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	} as ModelSpec<Api>);
}

describe("createSkillDescriptionCompressor", () => {
	it("never selects Gemini Flash and falls back to Gemini Hydrogen / Neon on antigravity-cli", () => {
		const agyFlash = makeModel("antigravity-cli", "gemini-3.8-flash", "antigravity-acp");
		const agyNeon = makeModel("antigravity-cli", "gemini-4-neon", "antigravity-acp");
		const registry = {
			getAvailable: () => [agyFlash, agyNeon],
			getAvailableForProviders: () => [agyFlash, agyNeon],
		} as unknown as ModelRegistry;
		const settings = Settings.isolated({
			models: { offline: true },
			modelRoles: { smol: "antigravity-cli/gemini-3.8-flash" },
		});

		const compressor = createSkillDescriptionCompressor(registry, settings, {
			getSessionProvider: () => "antigravity-cli",
		});

		expect(compressor.modelKey()).toBe("antigravity-cli/gemini-4-neon");
	});

	it("prefers Gemini Hydrogen over Neon when both are available and Flash is excluded", () => {
		const agyFlash = makeModel("antigravity-cli", "gemini-3.8-flash", "antigravity-acp");
		const agyNeon = makeModel("antigravity-cli", "gemini-4-neon", "antigravity-acp");
		const agyHydrogen = makeModel("antigravity-cli", "gemini-4-hydrogen", "antigravity-acp");
		const registry = {
			getAvailable: () => [agyFlash, agyNeon, agyHydrogen],
			getAvailableForProviders: () => [agyFlash, agyNeon, agyHydrogen],
		} as unknown as ModelRegistry;
		const settings = Settings.isolated({
			models: { offline: true },
		});

		const compressor = createSkillDescriptionCompressor(registry, settings, {
			getSessionProvider: () => "antigravity-cli",
		});

		expect(compressor.modelKey()).toBe("antigravity-cli/gemini-4-hydrogen");
	});

	it("batches multiple uncached skills into one sequential compressBatch call", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-skill-batch-"));
		const store = SkillDescriptionStore.open(path.join(tmpDir, "skill-descriptions.db"));
		let batchCalls = 0;
		let singleCalls = 0;
		const compressor: SkillDescriptionCompressor = {
			modelKey: () => "antigravity-cli/gemini-4-neon",
			async compress() {
				singleCalls += 1;
				return "single";
			},
			async compressBatch(requests) {
				batchCalls += 1;
				return new Map(requests.map(r => [r.name, `Use ${r.name} for its task.`]));
			},
		};
		try {
			const catalog = new RoutingHintCatalog({ store, compress: compressor });
			catalog.hints([
				{
					key: "k1",
					name: "skill-one",
					description: "Long description for skill one that exceeds the preview budget.",
					placeholder: "Long description…",
					render: () => "prompt 1",
				},
				{
					key: "k2",
					name: "skill-two",
					description: "Long description for skill two that exceeds the preview budget.",
					placeholder: "Long description…",
					render: () => "prompt 2",
				},
				{
					key: "k3",
					name: "skill-three",
					description: "Long description for skill three that exceeds the preview budget.",
					placeholder: "Long description…",
					render: () => "prompt 3",
				},
			]);
			await catalog.waitForPending();
			expect(batchCalls).toBe(1);
			expect(singleCalls).toBe(0);
			expect(store.get("k1")).toBe("Use skill-one for its task.");
			expect(store.get("k2")).toBe("Use skill-two for its task.");
			expect(store.get("k3")).toBe("Use skill-three for its task.");
		} finally {
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
