/**
 * Parser of the trusted `--subagent-policy` launch value. Free of runtime
 * imports: the CLI flag table loads it before the profile bootstrap.
 */

/**
 * Parse the policy command's argv: a non-empty JSON array of non-empty strings. The executable is
 * checked per policy operation, so a later install or removal is seen (managed-blocked meanwhile).
 */
export function parseSubagentPolicyArgv(raw: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("expected a JSON array of strings (the routing policy command's argv)");
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length === 0 ||
		!parsed.every(entry => typeof entry === "string" && entry.length > 0)
	) {
		throw new Error("expected a non-empty JSON array of non-empty strings");
	}
	return parsed;
}
