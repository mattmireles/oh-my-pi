import { describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { Effort } from "../src/effort";
import {
	FIREWORKS_ULTRAFAST_ROUTER,
	fireworksUltraFastModel,
	reachesFireworksUltraFast,
} from "../src/fireworks-ultrafast";
import { getBundledModels } from "../src/models";
import type { ModelSpec } from "../src/types";

function row(spec: Partial<ModelSpec<"openai-completions">> & { id: string; provider: string }) {
	return buildModel<"openai-completions">({
		name: spec.id,
		api: "openai-completions",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_192,
		...spec,
	});
}

describe("the pinned Fireworks Ultra-fast row", () => {
	it("bills the published preview prices and declares the model's full capabilities", () => {
		const model = fireworksUltraFastModel();
		expect(model.cost).toEqual({ input: 0.375, output: 1.5, cacheRead: 0.0075, cacheWrite: 0 });
		expect(model.contextWindow).toBe(1_048_576);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.effortMap).toMatchObject({ medium: Effort.High, xhigh: Effort.High });
	});

	it("is in no bundled list, where automatic choices would find it", () => {
		expect(getBundledModels("fireworks").filter(reachesFireworksUltraFast)).toEqual([]);
	});

	it("recognizes every row that would reach its router, and no neighbour", () => {
		const reaching = [
			row({ provider: "fireworks", id: "deepseek-v4.1-flash-1214-ultrafast" }),
			row({ provider: "fireworks", id: FIREWORKS_ULTRAFAST_ROUTER }),
			row({ provider: "mine", id: "cheap", requestModelId: FIREWORKS_ULTRAFAST_ROUTER }),
			row({
				provider: "mine",
				id: "cheap",
				baseUrl: "https://proxy.example/v1",
				requestModelId: FIREWORKS_ULTRAFAST_ROUTER,
			}),
		];
		const others = [
			row({ provider: "fireworks", id: "deepseek-v4.1-flash" }),
			row({ provider: "fireworks", id: "glm-5.3-fast" }),
			row({ provider: "fireworks-nexus", id: "nexus", requestModelId: FIREWORKS_ULTRAFAST_ROUTER }),
		];
		expect(reaching.map(reachesFireworksUltraFast)).toEqual([true, true, true, true]);
		expect(others.map(reachesFireworksUltraFast)).toEqual([false, false, false]);
	});
});
