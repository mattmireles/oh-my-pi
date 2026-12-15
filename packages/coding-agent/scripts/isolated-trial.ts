import * as path from "node:path";
import type { TrialPin } from "../src/cli/isolated/trial-pin";

/** Virtual file only. No build step opens the pinned directory. */
export function isolatedTrialFiles(pin: TrialPin): Record<string, string> {
	const input = path.resolve(import.meta.dir, "../src/cli/isolated/trial-pin.ts");
	return { [input]: `export const trialPin = Object.freeze(${JSON.stringify(pin)});` };
}
