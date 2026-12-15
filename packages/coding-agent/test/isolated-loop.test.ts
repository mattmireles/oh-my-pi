import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage, Context, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as dispatchModule from "../src/cli/isolated/dispatch";
import { runLibrarian } from "../src/cli/isolated/loop";
import * as toolsModule from "../src/cli/isolated/tools";

const TEXT = { type: "text", text: "Answer\nwith a second line." } as const;
const CALL: ToolCall = { type: "toolCall", name: "current_date", id: "one", arguments: {} };

function message(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		content,
		stopReason,
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function turn(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "text_delta", contentIndex: 0, delta: "not-yet-approved text", partial: message });
	const reason = message.stopReason;
	if (reason === "error" || reason === "aborted") stream.push({ type: "error", reason, error: message });
	else stream.push({ type: "done", reason, message });
	stream.end();
	return stream;
}

type Dispatch = (context: Context, signal: AbortSignal) => AssistantMessageEventStream;
function fixture(dispatch: Dispatch, pipeBytes = 0) {
	const close = vi.fn();
	const execute = vi
		.fn<(call: ToolCall) => Promise<{ text: string; isError: boolean }>>()
		.mockResolvedValue({ text: "host result\nsecond line", isError: false });
	vi.spyOn(dispatchModule, "createLibrarianDispatch").mockReturnValue((context, signal) => ({
		stream: dispatch(context, signal),
		verify: vi.fn(),
	}));
	vi.spyOn(toolsModule, "openToolPipe").mockImplementation((_signal, countBytes) => {
		countBytes?.(pipeBytes);
		return { execute, close };
	});
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
		stdout.push(String(chunk));
		if (typeof callback === "function") callback(null);
		return true;
	});
	return {
		close,
		execute,
		stdout,
		records: () =>
			stdout
				.join("")
				.trimEnd()
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line)),
	};
}

afterEach(() => vi.restoreAllMocks());

describe("isolated Librarian loop", () => {
	test("replays signed thinking and paired tool results, but writes only projected protocol records", async () => {
		const secondCall: ToolCall = { ...CALL, id: "two", name: "library_rg", arguments: { args: ["hello"] } };
		const signed = { type: "thinking", thinking: "provider-only thought", thinkingSignature: "signature" } as const;
		const assistant = message([signed, CALL, secondCall], "toolUse");
		const dispatch = vi
			.fn<Dispatch>()
			.mockImplementationOnce(context => {
				expect(context.messages).toEqual([
					{ role: "user", content: "unaltered prompt\n", timestamp: expect.any(Number) },
				]);
				expect(context.systemPrompt).toBeUndefined();
				return turn(assistant);
			})
			.mockImplementationOnce(context => {
				expect(context.messages[1]).toBe(assistant);
				expect(context.messages.slice(2)).toEqual([
					{
						role: "toolResult",
						toolCallId: "one",
						toolName: "current_date",
						content: [{ type: "text", text: "host result\nsecond line" }],
						isError: false,
						timestamp: expect.any(Number),
					},
					{
						role: "toolResult",
						toolCallId: "two",
						toolName: "library_rg",
						content: [{ type: "text", text: "policy denied" }],
						isError: true,
						timestamp: expect.any(Number),
					},
				]);
				return turn(message([signed, TEXT], "stop"));
			});
		const io = fixture(dispatch);
		io.execute.mockResolvedValueOnce({ text: "host result\nsecond line", isError: false });
		io.execute.mockResolvedValueOnce({ text: "policy denied", isError: true });

		await runLibrarian("unaltered prompt\n", new AbortController().signal);

		expect(io.execute.mock.calls).toEqual([[CALL], [secondCall]]);
		const records = io.records();
		expect(records.map(record => record.type)).toEqual([
			"message_update",
			"tool_execution_start",
			"tool_execution_end",
			"tool_execution_start",
			"tool_execution_end",
			"message_update",
			"agent_end",
		]);
		expect(records[2]).toEqual({
			type: "tool_execution_end",
			toolCallId: "one",
			toolName: "current_date",
			result: { content: [{ type: "text", text: "host result\nsecond line" }] },
			isError: false,
		});
		expect(records.at(-1)).toEqual({
			type: "agent_end",
			messages: [{ role: "assistant", provider: "anthropic", model: "claude-opus-5-5", content: [TEXT] }],
		});
		expect(io.stdout.join("")).not.toMatch(/provider-only|signature|not-yet-approved|unaltered prompt/);
		expect(io.close).toHaveBeenCalledTimes(1);
	});

	test("refusal withholds partial answer, attempted tools, and raw provider diagnostic", async () => {
		const refused = {
			...message([TEXT, CALL], "error"),
			errorMessage: "provider refused: private upstream details",
			stopDetails: { type: "refusal", explanation: "private refusal explanation" },
		};
		const dispatch = vi.fn(() => turn(refused));
		const io = fixture(dispatch);

		await expect(runLibrarian("query", new AbortController().signal)).rejects.toThrow(
			/^Isolated Librarian run failed$/,
		);

		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(io.execute).not.toHaveBeenCalled();
		expect(io.records()).toEqual([{ type: "message_update", assistantMessageEvent: { type: "text_delta" } }]);
		expect(io.close).toHaveBeenCalledTimes(1);
	});

	test.each(["bash", "read"])("rejects invalid %s before forwarding any call in its turn", async name => {
		const inject: ToolCall = { ...CALL, id: "two", name };
		const io = fixture(() => turn(message([CALL, inject], "toolUse")));

		await expect(runLibrarian("query", new AbortController().signal)).rejects.toThrow();

		expect(io.execute).not.toHaveBeenCalled();
		expect(io.records().map(record => record.type)).toEqual(["message_update"]);
	});

	test("a broken fd3 call is terminal, not an error result the model can retry", async () => {
		const dispatch = vi.fn(() => turn(message([CALL], "toolUse")));
		const io = fixture(dispatch);
		io.execute.mockRejectedValueOnce(new Error("private host failure"));

		await expect(runLibrarian("query", new AbortController().signal)).rejects.toThrow(
			/^Isolated Librarian run failed$/,
		);

		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(io.records().map(record => record.type)).toEqual(["message_update", "tool_execution_start"]);
		expect(io.close).toHaveBeenCalledTimes(1);
	});

	test("cancellation aborts a stalled provider and closes fd3 without final output", async () => {
		const abort = new AbortController();
		const started = Promise.withResolvers<AbortSignal>();
		const io = fixture((_context, signal) => {
			const stalled = new AssistantMessageEventStream();
			signal.addEventListener("abort", () => stalled.fail(signal.reason), { once: true });
			started.resolve(signal);
			return stalled;
		});
		const running = runLibrarian("query", abort.signal);
		const providerSignal = await started.promise;

		abort.abort(new Error("private cancellation reason"));
		await expect(running).rejects.toThrow(/^Isolated Librarian run failed$/);

		expect(providerSignal.aborted).toBe(true);
		expect(io.stdout).toEqual([]);
		expect(io.close).toHaveBeenCalledTimes(1);
	});

	test("shares the UTF-8 budget with fd3 and never writes a partial final record", async () => {
		const io = fixture(
			() => turn(message([{ type: "text", text: "é".repeat(1024) }], "stop")),
			16 * 1024 * 1024 - 1600,
		);

		await expect(runLibrarian("query", new AbortController().signal)).rejects.toThrow();

		expect(io.records().map(record => record.type)).toEqual(["message_update"]);
		expect(io.close).toHaveBeenCalledTimes(1);
	});
});
