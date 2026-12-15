export interface TrialPin {
	readonly homedir: string;
	readonly dev: number;
	readonly ino: number;
}

// Source, package and ordinary binary builds have no account. The private
// compiler replaces this module in memory, never on disk or at runtime.
export const trialPin: TrialPin | undefined = undefined;
