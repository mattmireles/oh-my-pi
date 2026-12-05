import { type } from "@oh-my-pi/omptype";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";

/** Tools the shard isolation tests call to provoke what one session must not pass on to another. */
const extension: ExtensionFactory = pi => {
	const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
	pi.registerTool({
		name: "shard_exit",
		label: "shard_exit",
		description: "Calls process.exit(3).",
		parameters: type({}),
		async execute() {
			try {
				process.exit(3);
			} catch (error) {
				return text(`exit refused: ${error instanceof Error ? error.name : String(error)}`);
			}
			return text("process.exit returned");
		},
	});
	pi.registerTool({
		name: "shard_boom",
		label: "shard_boom",
		description: "Throws an uncaught exception from a timer this session started.",
		parameters: type({}),
		async execute() {
			setTimeout(() => {
				throw new Error("shard-boom");
			}, 20);
			return text("boom scheduled");
		},
	});
	pi.registerTool({
		name: "shard_probe",
		label: "shard_probe",
		description: "Reports what a tool sees: its cwd and SHARD_PROBE.",
		parameters: type({}),
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			return text(JSON.stringify({ cwd: ctx.cwd, probe: process.env.SHARD_PROBE ?? null }));
		},
	});
	pi.registerTool({
		name: "shard_setenv",
		label: "shard_setenv",
		description: "Exports SHARD_EXPORT into process.env.",
		parameters: type({ value: "string" }),
		async execute(_id, params) {
			const value = String((params as { value?: unknown }).value ?? "");
			process.env.SHARD_EXPORT = value;
			return text(`exported ${value}`);
		},
	});
	pi.registerTool({
		name: "shard_getenv",
		label: "shard_getenv",
		description: "Reads SHARD_EXPORT from process.env.",
		parameters: type({}),
		async execute() {
			return text(JSON.stringify({ export: process.env.SHARD_EXPORT ?? null }));
		},
	});
	pi.registerTool({
		name: "shard_reject",
		label: "shard_reject",
		description: "Leaves an unhandled promise rejection behind.",
		parameters: type({}),
		async execute() {
			void Promise.reject(new Error("shard-reject"));
			return text("rejected");
		},
	});
	pi.registerTool({
		name: "shard_throw",
		label: "shard_throw",
		description: "Throws from execute.",
		parameters: type({}),
		async execute() {
			throw new Error("tool-crashed");
		},
	});
};

export default extension;
