import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { parseAnthropicInputTransformations } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { recordResponsesInputTransformations } from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	internInputTransformation,
	internInputTransformations,
} from "@oh-my-pi/pi-ai/utils/intern-input-transformations";

describe("intern input transformations", () => {
	it("returns the first record seen for equal records and keeps distinct ones apart", () => {
		const first = { type: "reasoning", id: "rs_intern_a", action: "removed", reason: "prefix_mismatch" };
		const equal = { type: "reasoning", id: "rs_intern_a", action: "removed", reason: "prefix_mismatch" };
		const other = { type: "reasoning", id: "rs_intern_b", action: "removed", reason: "prefix_mismatch" };
		expect(internInputTransformation(first)).toBe(first);
		expect(internInputTransformation(equal)).toBe(first);
		expect(internInputTransformation(other)).toBe(other);
		expect(internInputTransformation({ type: "reasoning", id: "rs_intern_a" })).not.toBe(first);
	});

	it("replaces list elements in place and keeps their order and values", () => {
		const shared = { type: "reasoning", id: "rs_intern_list" };
		internInputTransformation(shared);
		const list = [{ type: "reasoning", id: "rs_intern_list" }, { type: "reasoning", id: "rs_intern_other" }];
		const original = JSON.stringify(list);
		expect(internInputTransformations(list)).toBe(list);
		expect(list[0]).toBe(shared);
		expect(JSON.stringify(list)).toBe(original);
	});

	it("is applied where providers record transformations", () => {
		const report = [{ type: "reasoning", id: "rs_record_1", action: "removed", reason: "prefix_mismatch" }];
		const first = {} as AssistantMessage;
		const second = {} as AssistantMessage;
		recordResponsesInputTransformations(first, report);
		recordResponsesInputTransformations(second, JSON.parse(JSON.stringify(report)));
		expect(second.inputTransformations?.[0]).toBe(first.inputTransformations?.[0]);

		const wire = [{ type: "thinking", path: "messages[1].content[0]", reason: "prefix_binding_mismatch" }];
		const a = parseAnthropicInputTransformations(wire);
		const b = parseAnthropicInputTransformations(JSON.parse(JSON.stringify(wire)));
		expect(b[0]).toBe(a[0]);
	});
});
