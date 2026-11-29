import { describe, expect, it } from "bun:test";
import { sanitizeAntigravitySystemPrompt } from "../src/providers/antigravity-cli/host";

describe("sanitizeAntigravitySystemPrompt", () => {
	it("strips OMP's standalone default opener line that triggers Antigravity synthetic 429 rejections", () => {
		const input = "You are omp's trusted coding assistant.\n\n# Engineering\n- Keep it simple.";
		expect(sanitizeAntigravitySystemPrompt(input)).toBe("# Engineering\n- Keep it simple.");
		expect(sanitizeAntigravitySystemPrompt("You are omp's trusted coding assistant.")).toBe("");
	});

	it("handles leading horizontal whitespace and CRLF line endings without altering the remaining prompt", () => {
		const input = "  You are omp's trusted coding assistant.  \r\n\r\n# Engineering\r\n- Keep it simple.";
		expect(sanitizeAntigravitySystemPrompt(input)).toBe("# Engineering\r\n- Keep it simple.");
	});

	it("preserves prompts where caller text shares the opening line or uses a custom opener", () => {
		const sameLine = "You are omp's trusted coding assistant. Preserve this paragraph.";
		expect(sanitizeAntigravitySystemPrompt(sameLine)).toBe(sameLine);

		const custom = "# Custom Assistant\n\nFollow repo conventions.";
		expect(sanitizeAntigravitySystemPrompt(custom)).toBe(custom);
	});
});
