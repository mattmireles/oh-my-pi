/**
 * Parser of the trusted `--subagent-policy` launch value. Free of runtime
 * imports: the CLI flag table loads it before the profile bootstrap.
 */

/**
 * The trusted routing policy of a managed session: the policy command's argv, or the reason the host
 * could not provide one (managed-blocked: every ordinary delegation is refused with that reason).
 */
export type SubagentPolicy = readonly string[] | { readonly blocked: string; readonly protocol?: 2 };

/** The trusted launch selects the wire version, including when the host must block delegation. */
export function routingProtocol(policy: SubagentPolicy): 1 | 2 {
	if ("blocked" in policy) return policy.protocol ?? 1;
	const flag = policy.indexOf("--protocol", 1);
	if (flag === -1) return 1;
	if (flag !== policy.length - 2 || policy.at(-1) !== "2")
		throw new Error("Invalid managed protocol suffix: expected --protocol 2");
	return 2;
}

/**
 * Parse the launch value: a non-empty JSON array of non-empty strings (the policy command's argv), or
 * `{"blocked":"<reason>"}`. The executable is checked per policy operation, so a later install or
 * removal is seen (managed-blocked meanwhile).
 */
export function parseSubagentPolicy(raw: string): SubagentPolicy {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(
			'expected a JSON array of strings (the routing policy command\'s argv) or {"blocked":"<reason>"}',
		);
	}
	if (Array.isArray(parsed)) {
		if (parsed.length === 0 || !parsed.every(entry => typeof entry === "string" && entry.length > 0)) {
			throw new Error("expected a non-empty JSON array of non-empty strings");
		}
		return parsed;
	}
	if (typeof parsed === "object" && parsed !== null && "blocked" in parsed) {
		const reason = parsed.blocked;
		if (typeof reason === "string" && reason.trim().length > 0) {
			if (Object.keys(parsed).length === 1) return { blocked: reason.trim() };
			if (Object.keys(parsed).length === 2 && "protocol" in parsed && parsed.protocol === 2) {
				return { blocked: reason.trim(), protocol: 2 };
			}
		}
	}
	throw new Error('expected a JSON argv array or {"blocked":"<non-empty reason>"}');
}

/** The managed-blocked reason of `policy`, or undefined for a runnable argv. */
export function subagentPolicyBlocked(policy: SubagentPolicy): string | undefined {
	return "blocked" in policy ? policy.blocked : undefined;
}
