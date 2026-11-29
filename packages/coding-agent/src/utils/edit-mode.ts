import { type CatalogAxesInputs, resolveCatalogAxes } from "@oh-my-pi/pi-catalog/compat/resolve";
import { AmbiguousIdentityError } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { getBundledModel, getBundledModels, isGeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { $flag } from "@oh-my-pi/pi-utils";

import {
	findOpenRouterRouteVariant,
	formatModelString,
	formatModelStringWithRouting,
	resolveRoutedModelSelector,
} from "../config/model-resolver";
import { parseModelString } from "../config/model-selector";
import type { Settings } from "../config/settings";
import { cfgEditMode, type EditModeSetting, editModelVariants, normalizeEditMode } from "../edit/settings";
import type { EditMode } from "../tools/details/edit";
import { matchModelPattern } from "./model-patterns";

function lookupBundledModel(rawProvider: string, id: string): Model<Api> | undefined {
	const provider = rawProvider.toLowerCase();
	if (!isGeneratedProvider(provider)) return undefined;
	return getBundledModel(provider, id) ?? findOpenRouterRouteVariant(`${provider}/${id}`, getBundledModels(provider));
}

const BUNDLED_MODEL_FINDER = { find: lookupBundledModel };

function readCatalogEditMode(spec: CatalogAxesInputs): EditMode | undefined {
	const value = resolveCatalogAxes(spec).defaultEditMode;
	return typeof value === "string" ? normalizeEditMode(value) : undefined;
}

function resolveUnbundledStringModel(selector: string): { spec: CatalogAxesInputs; unroutedModel: string } | undefined {
	const parsed = parseModelString(selector, { allowMaxSuffix: true, allowAutoAlias: true });
	if (!parsed) return undefined;
	// String-only fallback omits `reasoning` (and `api` for unbundled models), so only provider/model rules apply.
	return {
		spec: { provider: parsed.provider.toLowerCase(), id: parsed.id },
		unroutedModel: `${parsed.provider}/${parsed.id}`,
	};
}

function resolveCatalogEditMode(spec: CatalogAxesInputs | undefined): EditMode | undefined {
	if (!spec) return undefined;
	try {
		return readCatalogEditMode(spec);
	} catch (error) {
		if (!(error instanceof AmbiguousIdentityError)) throw error;
		// Retain provider-level rules even when a custom/runtime model id is taxonomically ambiguous.
		return readCatalogEditMode({
			provider: spec.provider,
			providerType: spec.providerType,
			api: spec.api,
			id: "",
		});
	}
}

/** `edit.modelVariants` entry for `model`: the longest pattern occurring in it (case-insensitive). */
export function editVariantForModel(settings: Settings, model: string | undefined): EditMode | undefined {
	return matchModelPattern(editModelVariants.get(settings), model);
}

/** Evaluates compiled `edit.modelVariants` longest-first across raw and canonical routed selectors. */
function matchEditVariant(settings: Settings, selectors: readonly (string | undefined)[]): EditMode | undefined {
	const lowered = selectors.filter((value): value is string => Boolean(value)).map(value => value.toLowerCase());
	if (lowered.length === 0) return undefined;
	return editModelVariants.get(settings).find(entry => lowered.some(selector => selector.includes(entry.patternLower)))
		?.value;
}

export interface EditModeSessionLike {
	settings: Settings;
	getActiveModel?: () => Model<Api> | undefined;
	getActiveModelString?: () => string | undefined;
}

/**
 * Edit tool variant for the active model, or `"none"` when `edit.mode` removes the tool.
 * `"none"` wins over `edit.modelVariants`: tool registration follows the setting, not the model.
 */
export function resolveEditMode(session: EditModeSessionLike): EditModeSetting {
	const mode = cfgEditMode.get(session.settings);
	if (mode === "none") return mode;

	const activeModelObj = session.getActiveModel?.();
	const rawModel = session.getActiveModelString?.();
	const resolvedModel =
		activeModelObj ?? (rawModel ? resolveRoutedModelSelector(BUNDLED_MODEL_FINDER, rawModel)?.model : undefined);
	const canonicalRouted = resolvedModel ? formatModelStringWithRouting(resolvedModel) : undefined;
	const modelVariant = matchEditVariant(session.settings, [rawModel, canonicalRouted]);
	if (modelVariant) return modelVariant;
	// `PI_EDIT_VARIANT` pins the mode exactly; only settings-derived hashline adapts to the model.
	if (cfgEditMode.provenance(session.settings) === "env") return mode;
	if (mode === "hashline" && !$flag("PI_STRICT_EDIT_MODE") && (rawModel || resolvedModel)) {
		const unbundled = !resolvedModel && rawModel ? resolveUnbundledStringModel(rawModel) : undefined;
		const catalogEditMode = resolveCatalogEditMode(resolvedModel ?? unbundled?.spec);
		if (catalogEditMode) return catalogEditMode;
		const unroutedModel = resolvedModel ? formatModelString(resolvedModel) : (unbundled?.unroutedModel ?? rawModel);
		if (unroutedModel) {
			const identity = classifyModel("", unroutedModel, { lenient: true });
			if (
				identity.class === "kimi" ||
				identity.class === "mimo" ||
				identity.class === "minimax" ||
				identity.class === "deepseek" ||
				identity.class === "stepfun" ||
				identity.family === "codex-spark" ||
				(identity.class === "glm" && identity.family === "flash" && identity.revision === "5.3.0") ||
				(identity.class === "qwen" && identity.revision === "3.8.0")
			) {
				return "replace";
			}
		}
	}
	return mode;
}

/**
 * The grammar `edit` calls take under `session`, as an `EditTool` without a pinned mode reads
 * them: `magic` applies its model-written batch through `replace`, and `none` keeps a valid
 * schema until the next built-in reconcile unregisters the tool.
 */
export function resolveEditToolMode(session: EditModeSessionLike): EditMode {
	const mode = resolveEditMode(session);
	return mode === "none" || mode === "magic" ? "replace" : mode;
}
