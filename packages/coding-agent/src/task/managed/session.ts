/**
 * The sdk seam of managed routing. A session whose `rootSessionId` names a
 * managed root and that runs as a subagent (`taskDepth > 0`) is a managed
 * child however it was created: it gets a send gate (no authorization = no
 * request), no model or server-side fallback, no inherited parent account pin,
 * and, for a subscription route, a strict credential binding to exactly the
 * login(s) of the scheduled pool. Exempt spawns (specialists, system-job children) keep their own chains.
 */
import type { CreateAgentSessionOptions } from "../../sdk";
import { managedRootById } from "./roots";

/** `options` rewritten for a managed child, or undefined for any session outside a managed tree. */
export function managedChildSessionOptions(options: CreateAgentSessionOptions): CreateAgentSessionOptions | undefined {
	if ((options.taskDepth ?? 0) <= 0 || !managedRootById(options.rootSessionId)) return undefined;
	const grant = options.managedAuthorization;
	if (grant?.kind === "exempt") return options;
	const credentials = grant?.credentials;
	return {
		...options,
		disableModelFallback: true,
		disableServerSideFallback: true,
		credentialSourceSessionId: undefined,
		oauthAccountPools: credentials ? { [credentials.provider]: credentials.identityKeys } : options.oauthAccountPools,
		strictAccountPools: credentials !== undefined,
	};
}
