import { $env, isAmbientKeyLockEnv } from "@oh-my-pi/pi-utils";

/** Foundry mode (`CLAUDE_CODE_USE_FOUNDRY`) is environment-only, so the ambient-key lock keeps it off. */
export function isFoundryEnabled(): boolean {
	if (isAmbientKeyLockEnv()) return false;
	const value = $env.CLAUDE_CODE_USE_FOUNDRY;
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}
