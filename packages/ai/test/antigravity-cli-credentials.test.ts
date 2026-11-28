import { describe, expect, it } from "bun:test";
import { agyCredentialEnv } from "../src/providers/antigravity-cli/credentials";

describe("agyCredentialEnv", () => {
	it("forces file-based token storage for both agy 1.5.9 (SSH_TTY) and agy >= 1.5.19 (AGY_CLI_FORCE_FILE_TOKEN_STORAGE)", () => {
		expect(agyCredentialEnv()).toEqual({
			SSH_TTY: "omp-agy-file-auth",
			AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		});
	});
});
