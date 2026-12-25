import { isFireworksUltraFastRoute } from "../fireworks-ultrafast";
import type { Model } from "../types";
import { isCatalogEndpointUrl } from "./catalog-endpoint";
import { resolveCatalogPolicy } from "./catalog-policy";

const known = new WeakMap<Model, boolean>();

/**
 * Whether `model` is served by a host known to support native tool calls (`native-tool-calls` axis), so text
 * it writes never stands in for one. A host contract: a custom `baseUrl` under the same provider id reaches
 * some other server, about which nothing is known. The pinned Fireworks Ultra-fast row is in no KDL rule; its
 * router takes native calls only, and its sender refuses a request whose tools were written into the prompt.
 */
export function hasKnownNativeToolCalls(model: Model): boolean {
	let result = known.get(model);
	if (result === undefined) {
		result =
			isFireworksUltraFastRoute(model) ||
			(resolveCatalogPolicy(model).nativeToolCalls === true && isCatalogEndpointUrl(model, model.baseUrl));
		known.set(model, result);
	}
	return result;
}
