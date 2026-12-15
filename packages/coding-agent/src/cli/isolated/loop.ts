import type { AssistantMessage, AssistantMessageEventStream, Context, ToolCall } from "@oh-my-pi/pi-ai";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { createLibrarianDispatch } from "./dispatch";
import { encodeCall, librarianTools, openToolPipe } from "./tools";

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_TURNS = 32;
const IDLE_MS = 45_000;
const UPDATE_INTERVAL_MS = 1_000;

async function completedTurn(
	stream: AssistantMessageEventStream,
	signal: AbortSignal,
	emit: (record: object) => Promise<void>,
): Promise<AssistantMessage> {
	let lastUpdate = -Infinity;
	for await (const event of stream) {
		signal.throwIfAborted();
		if (event.type === "done" || event.type === "error") break;
		const now = performance.now();
		if (now - lastUpdate < UPDATE_INTERVAL_MS) continue;
		lastUpdate = now;
		// Progress only: incremental content is not trustworthy until the turn
		// finishes, and reasoning and opaque replay state never leave the loop.
		await emit({ type: "message_update", assistantMessageEvent: { type: event.type } });
	}
	return stream.result();
}

/** Run one prompt with fixed subscription transport and host-owned tool execution. */
export async function runLibrarian(prompt: string, signal: AbortSignal): Promise<void> {
	const controller = new AbortController();
	const runSignal = AbortSignal.any([signal, controller.signal]);
	const idle = setTimeout(() => controller.abort(), IDLE_MS);
	// Reserve the terminal refusal even if a frame would exhaust the budget.
	let bytesLeft = MAX_BYTES - Buffer.byteLength(prompt) - 64;
	const countBytes = (bytes: number) => {
		bytesLeft -= bytes;
		if (bytesLeft < 0) throw new Error("Librarian I/O limit exceeded");
	};
	const emit = async (record: object): Promise<void> => {
		runSignal.throwIfAborted();
		const line = `${JSON.stringify(record)}\n`;
		countBytes(Buffer.byteLength(line));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		process.stdout.write(line, error => (error ? reject(error) : resolve()));
		await raceWithSignal(promise, runSignal);
		runSignal.throwIfAborted();
		idle.refresh();
	};

	try {
		runSignal.throwIfAborted();
		const pipe = openToolPipe(runSignal, countBytes, () => controller.abort());
		try {
			const dispatch = createLibrarianDispatch();
			const context: Context = {
				messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
				tools: librarianTools,
			};
			const seenCallIds = new Set<string>();
			for (let turn = 1; turn <= MAX_TURNS; turn++) {
				runSignal.throwIfAborted();
				const { stream, verify } = dispatch(context, runSignal);
				const message = await raceWithSignal(completedTurn(stream, runSignal, emit), runSignal);
				runSignal.throwIfAborted();
				verify(message);
				if (
					message.api !== "anthropic-messages" ||
					message.provider !== "anthropic" ||
					message.model !== "claude-opus-5-5" ||
					message.fallbackCreditHandle ||
					message.stopDetails?.type === "refusal" ||
					message.stopDetails?.type === "sensitive" ||
					(message.stopReason !== "stop" && message.stopReason !== "toolUse")
				) {
					throw new Error("Librarian turn did not complete");
				}
				const calls: ToolCall[] = [];
				for (const block of message.content) {
					switch (block.type) {
						case "toolCall":
							if (message.stopReason !== "toolUse" || !block.id || seenCallIds.has(block.id)) {
								throw new Error("Invalid Librarian tool call");
							}
							seenCallIds.add(block.id);
							encodeCall(block, String(seenCallIds.size));
							calls.push(block);
							break;
						case "text":
						case "thinking":
						case "redactedThinking":
							break;
						default:
							throw new Error("Unexpected Librarian content block");
					}
				}
				if (message.stopReason === "stop") {
					const content = message.content
						.filter(block => block.type === "text")
						.map(({ text }) => ({ type: "text", text }));
					if (!content.some(block => block.text.trim())) throw new Error("Librarian returned no answer");
					const { role, provider, model } = message;
					await emit({ type: "agent_end", messages: [{ role, provider, model, content }] });
					return;
				}
				if (calls.length === 0 || turn === MAX_TURNS) throw new Error("Librarian could not continue");
				// Retain the native assistant message in memory, including signed
				// thinking, so the provider can replay it without reshaping it here.
				context.messages.push(message);
				for (const call of calls) {
					const identity = { toolCallId: call.id, toolName: call.name };
					await emit({ type: "tool_execution_start", ...identity });
					const { text, isError } = await raceWithSignal(pipe.execute(call), runSignal);
					const content = [{ type: "text" as const, text }];
					await emit({ type: "tool_execution_end", ...identity, result: { content }, isError });
					context.messages.push({ role: "toolResult", ...identity, content, isError, timestamp: Date.now() });
				}
			}
		} finally {
			controller.abort();
			pipe.close();
		}
	} catch {
		// Neither raw provider errors, host-policy failures, nor abort reasons
		// belong on the wire or in the CLI's failure diagnostic.
		throw new Error("Isolated Librarian run failed");
	} finally {
		clearTimeout(idle);
	}
}
