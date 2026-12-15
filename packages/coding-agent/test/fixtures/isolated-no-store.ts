import { loginAccount } from "../../src/cli/isolated/account";
import type * as Dispatch from "../../src/cli/isolated/dispatch";
import { runIsolated } from "../../src/cli/isolated/entry";

// Start Bun with a disposable HOME even for the equality control. Never
// pass a login path through argv, output, or the launch environment.
if (process.argv[2] === "equal") {
	const account = loginAccount();
	if (!account) process.exit(2);
	process.env.HOME = account.homedir;
}
process.exitCode = await runIsolated([process.argv[3]!]);
if (process.argv[2] === "boundary") {
	// The public refusal also covers module-load failures. Independently
	// require that this artifact's dispatch reaches the denied filesystem.
	const dispatch: typeof Dispatch = require("../../src/cli/isolated/dispatch");
	try {
		dispatch.probeSubscriptions();
		process.exitCode = 2;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EPERM" && code !== "EACCES") process.exitCode = 2;
	}
}
