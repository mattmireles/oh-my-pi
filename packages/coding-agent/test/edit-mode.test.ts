import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditFuzzyMatch, cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { type EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { type EditModeSessionLike, resolveEditMode } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";

const originalEditVariant = Bun.env.PI_EDIT_VARIANT;
const originalStrictEditMode = Bun.env.PI_STRICT_EDIT_MODE;

function restoreEnv(): void {
	if (originalEditVariant === undefined) {
		delete Bun.env.PI_EDIT_VARIANT;
	} else {
		Bun.env.PI_EDIT_VARIANT = originalEditVariant;
	}
	if (originalStrictEditMode === undefined) {
		delete Bun.env.PI_STRICT_EDIT_MODE;
	} else {
		Bun.env.PI_STRICT_EDIT_MODE = originalStrictEditMode;
	}
}

function createSession(args: {
	activeModel?: string;
	/** Configured `edit.modelVariants` entry keyed by the whole active model selector. */
	modelVariant?: EditMode;
	settingsMode?: EditMode;
}): EditModeSessionLike {
	// Persisted (global-layer) values: a runtime override would outrank `PI_EDIT_VARIANT`.
	const settings = Settings.isolated();
	cfgEditMode.set(settings, args.settingsMode ?? "hashline");
	if (args.modelVariant && args.activeModel) {
		cfgEditModelVariants.set(settings, { [args.activeModel]: args.modelVariant });
	}
	return { getActiveModelString: () => args.activeModel, settings };
}

describe("resolveEditMode", () => {
	beforeEach(() => {
		delete Bun.env.PI_EDIT_VARIANT;
		delete Bun.env.PI_STRICT_EDIT_MODE;
	});

	afterEach(() => {
		restoreEnv();
	});

	test("falls back from hashline to replace for Kimi models", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(resolveEditMode(createSession({ activeModel: "openrouter/moonshotai/Kimi-K2-Instruct" }))).toBe("replace");
	});

	test("falls back for K3 SKUs without changing ordinary or near-miss model edit mode", () => {
		for (const activeModel of [
			"k3",
			"kimi-code/k3",
			"kimi-coding/K3",
			"k3-256k",
			"K3-256K",
			"kimi-code/k3-256k",
			"kimi-coding/K3-256K",
		]) {
			expect(resolveEditMode(createSession({ activeModel }))).toBe("replace");
		}
		for (const activeModel of ["openai/gpt-5.5", "k30", "k3-custom", "k3-256kb", "kimi-code/k3-256k-custom"]) {
			expect(resolveEditMode(createSession({ activeModel }))).toBe("hashline");
		}
	});

	test("keeps explicit K3 edit-mode overrides ahead of the fallback", () => {
		for (const activeModel of ["kimi-code/k3", "kimi-coding/K3-256K"]) {
			expect(resolveEditMode(createSession({ activeModel, modelVariant: "hashline" }))).toBe("hashline");
			expect(resolveEditMode(createSession({ activeModel, settingsMode: "apply_patch" }))).toBe("apply_patch");

			Bun.env.PI_EDIT_VARIANT = "hashline";
			expect(resolveEditMode(createSession({ activeModel }))).toBe("hashline");
			delete Bun.env.PI_EDIT_VARIANT;

			Bun.env.PI_STRICT_EDIT_MODE = "1";
			expect(resolveEditMode(createSession({ activeModel }))).toBe("hashline");
			delete Bun.env.PI_STRICT_EDIT_MODE;
		}
	});

	test("falls back from hashline to replace for MiMo models", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(resolveEditMode(createSession({ activeModel: "xiaomi/MiMo-V2.5-Pro" }))).toBe("replace");
	});

	test("falls back from hashline to replace for DeepSeek models", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(resolveEditMode(createSession({ activeModel: "tensormesh/deepseek-ai/DeepSeek-V4-Flash" }))).toBe(
			"replace",
		);
		expect(resolveEditMode(createSession({ activeModel: "deepseek/deepseek-chat" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "deepseek/deepseek-reasoner" }))).toBe("replace");
	});

	test("falls back from hashline to replace for Step 3.7 Flash models", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(resolveEditMode(createSession({ activeModel: "kilo/stepfun/step-3.7-flash:free" }))).toBe("replace");
	});

	test("uses replace for Codex Spark without excluding other Codex models", () => {
		expect(resolveEditMode(createSession({ activeModel: "openai-codex/gpt-5.3-codex-spark" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "openai-codex/gpt-5.3-codex" }))).toBe("hashline");
	});

	test("uses replace across MiniMax model families", () => {
		expect(resolveEditMode(createSession({ activeModel: "openrouter/minimax/minimax-m1" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "minimax/MiniMax-M2.5" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "minimax/MiniMax-M3" }))).toBe("replace");
	});

	test("excludes GLM 5.3 Flash without excluding other GLM revisions or families", () => {
		expect(resolveEditMode(createSession({ activeModel: "zai/glm-5.3-flash" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "zai/glm-5.3" }))).toBe("hashline");
		expect(resolveEditMode(createSession({ activeModel: "zai/glm-4.7-flash" }))).toBe("hashline");
	});

	test("uses replace for Qwen 3.8 without changing other Qwen generations", () => {
		expect(resolveEditMode(createSession({ activeModel: "omlx/Qwen3.8-Flash-Next-oQ6e-mtp" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "lm-studio/qwen3.8-27b" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "openrouter/qwen/qwen3-coder" }))).toBe("hashline");
		expect(resolveEditMode(createSession({ activeModel: "openrouter/qwen/qwen3.5-35b-a3b" }))).toBe("hashline");
	});

	test("does not exclude non-Kimi Moonshot models", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(resolveEditMode(createSession({ activeModel: "moonshot/moonshot-v1-128k" }))).toBe("hashline");
	});

	test("keeps explicit model variants ahead of the Kimi fallback", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(
			resolveEditMode(
				createSession({ activeModel: "openrouter/moonshotai/Kimi-K2-Instruct", modelVariant: "hashline" }),
			),
		).toBe("hashline");
	});

	test("keeps PI_EDIT_VARIANT ahead of the Kimi fallback", () => {
		Bun.env.PI_EDIT_VARIANT = "hashline";

		expect(resolveEditMode(createSession({ activeModel: "openrouter/moonshotai/Kimi-K2-Instruct" }))).toBe(
			"hashline",
		);
	});

	test("only falls back when the resolved mode is hashline", () => {
		delete Bun.env.PI_EDIT_VARIANT;

		expect(
			resolveEditMode(
				createSession({ activeModel: "openrouter/moonshotai/Kimi-K2-Instruct", settingsMode: "apply_patch" }),
			),
		).toBe("apply_patch");
	});

	test("keeps strict edit mode ahead of the Kimi fallback", () => {
		delete Bun.env.PI_EDIT_VARIANT;
		Bun.env.PI_STRICT_EDIT_MODE = "1";

		expect(resolveEditMode(createSession({ activeModel: "openrouter/moonshotai/Kimi-K2-Instruct" }))).toBe(
			"hashline",
		);
	});

	test("falls back from hashline to replace for antigravity-cli models while respecting explicit overrides", () => {
		expect(resolveEditMode(createSession({ activeModel: "antigravity-cli/gemini-4-neon" }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "antigravity-cli/unknown-discovered-model" }))).toBe(
			"replace",
		);
		expect(resolveEditMode(createSession({ activeModel: "google/gemini-4-neon" }))).toBe("hashline");
		expect(
			resolveEditMode(createSession({ activeModel: "antigravity-cli/gemini-4-neon", modelVariant: "hashline" })),
		).toBe("hashline");

		Bun.env.PI_STRICT_EDIT_MODE = "1";
		expect(resolveEditMode(createSession({ activeModel: "antigravity-cli/gemini-4-neon" }))).toBe("hashline");
	});

	test("preserves pinned upstream routes for overrides without breaking family fallbacks", () => {
		const neonModel = getBundledModel("antigravity-cli", "gemini-4-neon");
		const overrideSettings = Settings.isolated();
		cfgEditMode.set(overrideSettings, "hashline");
		cfgEditModelVariants.set(overrideSettings, {
			"antigravity-cli/gemini-4-neon": "hashline",
			"openrouter/z-ai/glm-4.7@cerebras": "apply_patch",
		});
		expect(resolveEditMode({ settings: overrideSettings, getActiveModel: () => neonModel })).toBe("hashline");

		const baseOpenRouterModel = getBundledModel<"openai-completions">("openrouter", "z-ai/glm-4.7");
		const pinnedGlm = {
			...baseOpenRouterModel,
			compat: { ...baseOpenRouterModel.compat, openRouterRouting: { only: ["cerebras"] } },
		};
		expect(resolveEditMode({ settings: overrideSettings, getActiveModel: () => pinnedGlm })).toBe("apply_patch");

		// A tiered upstream pin on Qwen 3.8 must not alter its unpinned family fallback.
		const baseQwen = getBundledModel<"openai-completions">("openrouter", "qwen/qwen3.8-27b");
		const pinnedQwen = {
			...baseQwen,
			compat: { ...baseQwen.compat, openRouterRouting: { only: ["deepinfra/turbo"] } },
		};
		const defaultSettings = Settings.isolated();
		cfgEditMode.set(defaultSettings, "hashline");
		expect(resolveEditMode({ settings: defaultSettings, getActiveModel: () => pinnedQwen })).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: "openrouter/qwen/qwen3.8-27b:high@deepinfra/turbo" }))).toBe(
			"replace",
		);
		expect(resolveEditMode(createSession({ activeModel: "openrouter/qwen/qwen3.8-27b@deepinfra/turbo:high" }))).toBe(
			"replace",
		);
		expect(resolveEditMode(createSession({ activeModel: "openrouter/qwen/qwen3.8-27b:nitro@deepinfra/turbo" }))).toBe(
			"replace",
		);

		// Route-specific overrides apply consistently regardless of whether :high precedes or follows @upstream,
		// whether one or both getters are supplied, and longest-key-wins still beats shorter generic patterns.
		const routeOverrideSettings = Settings.isolated();
		cfgEditMode.set(routeOverrideSettings, "hashline");
		cfgEditModelVariants.set(routeOverrideSettings, {
			qwen: "patch",
			"openrouter/qwen/qwen3.8-27b@deepinfra/turbo": "apply_patch",
		});
		expect(
			resolveEditMode({
				settings: routeOverrideSettings,
				getActiveModelString: () => "openrouter/qwen/qwen3.8-27b:high@deepinfra/turbo",
			}),
		).toBe("apply_patch");
		expect(
			resolveEditMode({
				settings: routeOverrideSettings,
				getActiveModelString: () => "openrouter/qwen/qwen3.8-27b@deepinfra/turbo:high",
			}),
		).toBe("apply_patch");
		expect(
			resolveEditMode({
				settings: routeOverrideSettings,
				getActiveModel: () => pinnedQwen,
				getActiveModelString: () => "openrouter/qwen/qwen3.8-27b:high@deepinfra/turbo",
			}),
		).toBe("apply_patch");

		const exactOverrideSettings = Settings.isolated();
		cfgEditMode.set(exactOverrideSettings, "hashline");
		cfgEditModelVariants.set(exactOverrideSettings, {
			qwen: "patch",
			"openrouter/qwen/qwen3.8-27b:high@deepinfra/turbo": "apply_patch",
		});
		expect(
			resolveEditMode({
				settings: exactOverrideSettings,
				getActiveModelString: () => "openrouter/qwen/qwen3.8-27b:high@deepinfra/turbo",
			}),
		).toBe("apply_patch");
	});

	test("handles ambiguous custom model IDs without throwing while retaining provider defaults", () => {
		expect(resolveEditMode(createSession({ activeModel: "local/qwen3-next-qwen3-omni" }))).toBe("hashline");
		expect(resolveEditMode(createSession({ activeModel: "antigravity-cli/qwen3-next-qwen3-omni" }))).toBe("replace");
	});

	test("preserves literal @ model IDs in string-only edit-mode resolution", () => {
		const cfDeepSeekId = "workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731";
		const cfDeepSeek = getBundledModel("cloudflare-ai-gateway", cfDeepSeekId);
		const defaultSettings = Settings.isolated();
		cfgEditMode.set(defaultSettings, "hashline");
		expect(resolveEditMode({ settings: defaultSettings, getActiveModel: () => cfDeepSeek })).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: `cloudflare-ai-gateway/${cfDeepSeekId}` }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: `cloudflare-ai-gateway/${cfDeepSeekId}:high` }))).toBe(
			"replace",
		);
		expect(resolveEditMode(createSession({ activeModel: `my-gateway/${cfDeepSeekId}` }))).toBe("replace");
		expect(resolveEditMode(createSession({ activeModel: `my-gateway/${cfDeepSeekId}:high` }))).toBe("replace");
	});
});

describe("PI_EDIT_FUZZY", () => {
	const originalEditFuzzy = Bun.env.PI_EDIT_FUZZY;

	afterEach(() => {
		if (originalEditFuzzy === undefined) delete Bun.env.PI_EDIT_FUZZY;
		else Bun.env.PI_EDIT_FUZZY = originalEditFuzzy;
	});

	test("forces fuzzy matching with 1/true and 0/false, deferring to edit.fuzzyMatch for auto or other text", () => {
		const fuzzyWith = (raw: string, configured: boolean) => {
			Bun.env.PI_EDIT_FUZZY = raw;
			const settings = Settings.isolated();
			cfgEditFuzzyMatch.set(settings, configured);
			return cfgEditFuzzyMatch.get(settings);
		};
		expect(fuzzyWith("1", false)).toBe(true);
		expect(fuzzyWith("true", false)).toBe(true);
		expect(fuzzyWith("0", true)).toBe(false);
		expect(fuzzyWith("false", true)).toBe(false);
		expect(fuzzyWith("auto", true)).toBe(true);
		expect(fuzzyWith("auto", false)).toBe(false);
		expect(fuzzyWith("bogus", true)).toBe(true);
	});
});
