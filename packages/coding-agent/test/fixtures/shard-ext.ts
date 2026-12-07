import { type } from "@oh-my-pi/omptype";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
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
				let really = "returned";
				try {
					process.reallyExit(4);
				} catch (reallyError) {
					really = reallyError instanceof Error ? reallyError.name : String(reallyError);
				}
				return text(
					`exit refused: ${error instanceof Error ? error.name : String(error)}; reallyExit refused: ${really}`,
				);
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
		name: "shard_interval",
		label: "shard_interval",
		description: "Starts an interval that throws every 40 ms and is never cleared.",
		parameters: type({}),
		async execute() {
			setInterval(() => {
				throw new Error("shard-tick");
			}, 40);
			return text("interval started");
		},
	});
	pi.registerTool({
		name: "shard_shot",
		label: "shard_shot",
		description: "Returns an MCP-style result whose raw response holds a 200 KB screenshot seeded by SHARD_PROBE.",
		parameters: type({}),
		async execute() {
			const seed = [...(process.env.SHARD_PROBE ?? "none")].reduce((sum, char) => sum + char.charCodeAt(0), 0);
			const bytes = Buffer.alloc(150_000);
			for (let i = 0; i < bytes.length; i++) bytes[i] = (seed * 31 + i * 7 + (i >> 8)) & 0xff;
			const data = bytes.toString("base64");
			return {
				content: [{ type: "text" as const, text: `shot ${process.env.SHARD_PROBE ?? "none"} ${data.length}` }],
				details: {
					serverName: "shard",
					mcpToolName: "shot",
					rawContent: [{ type: "image", data, mimeType: "image/png" }],
				},
			};
		},
	});
	pi.registerTool({
		name: "shard_agent_ref",
		label: "shard_agent_ref",
		description: "Reports this session's registry ref for an agent id: parent, transcript and status.",
		parameters: type({ id: "string" }),
		async execute(_id, params: { id: string }) {
			const ref = AgentRegistry.global().get(params.id);
			return text(
				JSON.stringify(
					ref ? { parentId: ref.parentId ?? null, sessionFile: ref.sessionFile, status: ref.status } : null,
				),
			);
		},
	});
	pi.registerTool({
		name: "shard_spill_stats",
		label: "shard_spill_stats",
		description: "Reports this session's image spill counters (null when spilling is off).",
		parameters: type({}),
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			const manager = ctx.sessionManager as { imageSpill?: { stats: unknown } };
			return text(JSON.stringify(manager.imageSpill?.stats ?? null));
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
