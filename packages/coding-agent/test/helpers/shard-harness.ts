/**
 * Test harness for `--mode rpc-shard`: a scripted OpenAI-compatible model server, an isolated engine
 * home, and a client that speaks the shard envelope to a real engine process.
 *
 * The model reads the newest user or tool message and obeys a one-line script:
 *   `CALL <tool> <json args>`   answer with that tool call (once per user turn); the tool result then
 *                               gets a short text reply that echoes its first 120 characters
 *   `SAY <text>`                answer with text
 *   `SLOW <ms> <text>`          answer with text, delaying the first token
 * Anything else is answered with "ok".
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..", "..");
const CLI = path.join(PACKAGE_ROOT, "src", "cli.ts");

export interface MockModel {
	url: string;
	port: number;
	/** Requests received, newest last: `[sessionTag, lastMessageText]`. */
	requests: string[];
	stop(): void;
}

function messageText(message: { content?: unknown } | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map(part => (typeof part === "object" && part && "text" in part ? String(part.text) : "")).join("");
	}
	return "";
}

const sse = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;

export function startMockModel(): MockModel {
	const requests: string[] = [];
	let counter = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 120,
		async fetch(request) {
			const url = new URL(request.url);
			if (!url.pathname.endsWith("/chat/completions")) {
				return new Response("{}", { headers: { "content-type": "application/json" } });
			}
			const body = (await request.json()) as { model: string; messages?: { role: string; content?: unknown }[] };
			const messages = body.messages ?? [];
			const last = messages[messages.length - 1];
			// The engine prepends system reminders to the user's text: the script is what follows them.
			const scripted =
				last?.role === "tool" ? last : [...messages].reverse().find(message => message.role === "user");
			const lastText = messageText(scripted).replace(/^(\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/, "");
			requests.push(lastText.slice(0, 200));
			if (process.env.SHARD_MOCK_DEBUG) console.error("MOCK", JSON.stringify(messages.map(message => ({ role: message.role, text: messageText(message).slice(0, 160) }))));
			const id = `chatcmpl-${++counter}`;
			const base = { id, object: "chat.completion.chunk", created: 1, model: body.model };
			const encoder = new TextEncoder();
			const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
			const stream = new ReadableStream({
				async start(controller) {
					const push = (value: unknown) => controller.enqueue(encoder.encode(sse(value)));
					const text = (content: string) => {
						push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
						for (let offset = 0; offset < content.length; offset += 8) {
							push({ ...base, choices: [{ index: 0, delta: { content: content.slice(offset, offset + 8) } }] });
						}
						push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
					};
					const userIndex = messages.map(message => message.role).lastIndexOf("user");
					const userText = messageText(messages[userIndex]).replace(/^(\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/, "");
					const loop = /^LOOP (\d+) (\S+) (.*)$/s.exec(userText.trim());
					const pace = /^PACE (\d+) (\d+) (.*)$/s.exec(userText.trim());
					if (loop && Number(loop[1]) > messages.slice(userIndex + 1).filter(message => message.role === "tool").length) {
						// Busy tool loop: the same tool call until N results exist after the user's message.
						push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
						push({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${counter}`, type: "function", function: { name: loop[2], arguments: loop[3] } }] } }] });
						push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
					} else if (loop) {
						text("loop done");
					} else if (pace && last?.role !== "tool") {
						// Streamed turn: N chunks, DELAY ms apart.
						push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
						for (let chunk = 0; chunk < Number(pace[1]); chunk++) {
							await Bun.sleep(Number(pace[2]));
							push({ ...base, choices: [{ index: 0, delta: { content: `${pace[3]} ` } }] });
						}
						push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
					} else if (last?.role === "tool") {
						text(`tool said: ${lastText.slice(0, 120)}`);
					} else {
						const call = /^CALL (\S+) (.*)$/s.exec(lastText.trim());
						const say = /^SAY (.*)$/s.exec(lastText.trim());
						const slow = /^SLOW (\d+) (.*)$/s.exec(lastText.trim());
						if (call) {
							push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
							push({
								...base,
								choices: [
									{
										index: 0,
										delta: {
											tool_calls: [
												{
													index: 0,
													id: `call_${counter}`,
													type: "function",
													function: { name: call[1], arguments: call[2] },
												},
											],
										},
									},
								],
							});
							push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
						} else if (slow) {
							await Bun.sleep(Number(slow[1]));
							text(slow[2]);
						} else if (say) {
							text(say[1]);
						} else {
							text("ok");
						}
					}
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				},
			});
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/v1`,
		port: server.port ?? 0,
		requests,
		stop: () => void server.stop(true),
	};
}

export interface ShardHome {
	root: string;
	home: string;
	agentDir: string;
	launchDir: string;
	overlayPath: string;
	cleanup(): void;
}

/** An isolated engine home with a `mock` provider pointing at `modelUrl` and a neutral launch directory. */
export function createShardHome(modelUrl: string, extraOverlay = ""): ShardHome {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-shard-")));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	const launchDir = path.join(root, "launch");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(launchDir, { recursive: true });
	// The engine spools output here when the reader is slow; a missing TMPDIR made the shard exit on a big frame.
	fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			"  mock:",
			`    baseUrl: ${modelUrl}`,
			"    apiKey: mock-key",
			"    api: openai-completions",
			"    models:",
			"      - id: mock-1",
			"        name: Mock One",
			"        reasoning: false",
			"        input: [text]",
			"        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
			"        contextWindow: 1000000",
			"        maxTokens: 4096",
			"      - id: mock-2",
			"        name: Mock Two",
			"        reasoning: false",
			"        input: [text]",
			"        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
			"        contextWindow: 1000000",
			"        maxTokens: 4096",
			"",
		].join("\n"),
	);
	const overlayPath = path.join(root, "overlay.yml");
	fs.writeFileSync(
		overlayPath,
		[
			"models:",
			"  offline: true",
			"mcp:",
			"  ambientDiscovery: false",
			"modelRoles:",
			'  default: "mock/mock-1"',
			extraOverlay,
			"",
		].join("\n"),
	);
	return { root, home, agentDir, launchDir, overlayPath, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Environment of an engine process: what Borg gives a worker, with an isolated HOME. */
export function engineEnv(home: ShardHome, extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home.home,
		TMPDIR: path.join(home.root, "tmp"),
		PI_NO_PTY: "1",
		PI_NOTIFICATIONS: "off",
		OMP_NO_AMBIENT_KEYS: "1",
		PI_CODEX_WEBSOCKET: "1",
		PI_SHARD_STRICT: process.env.SHARD_STRICT ?? "1",
		...(process.env.SHARD_TRACE ? { PI_SHARD_TRACE_DIRS: "1" } : {}),
		...extra,
	};
}

export type Frame = Record<string, unknown> & { type: string };

/** One reader of the engine's stdout: frames in order, waiters resolved as they arrive. */
export class ShardClient {
	readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly frames: Frame[] = [];
	readonly stderr: string[] = [];
	#waiters: { match: (frame: Frame) => boolean; resolve: (frame: Frame) => void; reject: (error: Error) => void }[] = [];
	#nextId = 0;
	#exited: Promise<number>;
	#gate: Promise<void> = Promise.resolve();
	#openGate: (() => void) | undefined;

	constructor(
		home: ShardHome,
		options: {
			command?: string[];
			env?: Record<string, string>;
			extraArgs?: string[];
			useOverlay?: boolean;
			mode?: "rpc-shard" | "rpc-ui";
		} = {},
	) {
		// SHARD_ENGINE_BIN runs the suite against a compiled engine binary instead of the sources.
		const compiled = process.env.SHARD_ENGINE_BIN;
		const command = options.command ?? (compiled ? [compiled] : [process.execPath, "--no-env-file", CLI]);
		this.proc = Bun.spawn(
			[
				...command,
				...(options.useOverlay === false ? [] : ["--config", home.overlayPath]),
				"--offline",
				"--mode",
				options.mode ?? "rpc-shard",
				...(options.extraArgs ?? []),
			],
			{ cwd: home.launchDir, env: engineEnv(home, options.env), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		void this.#readStdout();
		void this.#readStderr();
		this.#exited = this.proc.exited;
	}

	/** Stops reading the engine's stdout (its pipe fills and the engine sees backpressure) until {@link resumeReading}. */
	pauseReading(): void {
		if (this.#openGate) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#gate = promise;
		this.#openGate = resolve;
	}

	resumeReading(): void {
		this.#openGate?.();
		this.#openGate = undefined;
		this.#gate = Promise.resolve();
	}

	get pid(): number {
		return this.proc.pid;
	}

	get exited(): Promise<number> {
		return this.#exited;
	}

	async #readStdout(): Promise<void> {
		try {
			await this.#readStdoutLines();
		} finally {
			// The engine closed stdout: nothing more will arrive for anyone still waiting.
			const waiters = this.#waiters;
			this.#waiters = [];
			for (const waiter of waiters) waiter.reject(new Error(`Engine stdout ended; stderr tail: ${this.stderr.join("").slice(-800)}`));
		}
	}

	async #readStdoutLines(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of this.proc.stdout) {
			await this.#gate;
			buffer += decoder.decode(chunk, { stream: true });
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
				if (!line.startsWith("{")) continue;
				const frame = JSON.parse(line) as Frame;
				this.frames.push(frame);
				this.#waiters = this.#waiters.filter(waiter => {
					if (!waiter.match(frame)) return true;
					waiter.resolve(frame);
					return false;
				});
			}
		}
	}

	async #readStderr(): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of this.proc.stderr) this.stderr.push(decoder.decode(chunk));
	}

	/** Resolves with the first frame (already received or future) matching `match`. */
	waitFor(match: (frame: Frame) => boolean, timeoutMs = 30_000, label = "frame"): Promise<Frame> {
		const seen = this.frames.find(match);
		if (seen) return Promise.resolve(seen);
		const { promise, resolve, reject } = Promise.withResolvers<Frame>();
		const timer = setTimeout(
			() =>
				reject(
					new Error(
						`Timed out waiting for ${label}; stderr tail: ${this.stderr.join("").slice(-1500)}; last frames: ${this.frames
							.slice(-12)
							.map(frame => `${String(frame.session ?? "-")}:${frame.type}${frame.command ? `(${String(frame.command)})` : ""}`)
							.join(" ")}`,
					),
				),
			timeoutMs,
		);
		this.#waiters.push({
			match,
			resolve: frame => {
				clearTimeout(timer);
				resolve(frame);
			},
			reject: error => {
				clearTimeout(timer);
				reject(error);
			},
		});
		return promise;
	}

	send(frame: Record<string, unknown>): void {
		this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
		this.proc.stdin.flush();
	}

	/** Sends `frame` (with a fresh id) and resolves with its response. */
	async request(frame: Record<string, unknown>, timeoutMs = 60_000): Promise<Frame> {
		const id = `r${++this.#nextId}`;
		const response = this.waitFor(
			candidate => candidate.type === "response" && candidate.id === id,
			timeoutMs,
			`response to ${String(frame.type)} (${id})`,
		);
		this.send({ ...frame, id });
		return response;
	}

	async ready(): Promise<Frame> {
		return this.waitFor(frame => frame.type === "shard_ready", 60_000, "shard_ready");
	}

	/** `shard_open` + the session's `ready` frame. Resolves with the open response. */
	async open(session: string, spec: Record<string, unknown>, timeoutMs = 60_000): Promise<Frame> {
		const response = await this.request({ type: "shard_open", session, ...spec }, timeoutMs);
		if (response.success === true) {
			await this.waitFor(frame => frame.type === "ready" && frame.session === session, timeoutMs, `ready of ${session}`);
		}
		return response;
	}

	/** A session command: the response is the one carrying this session and the fresh id. */
	async command(session: string, frame: Record<string, unknown>, timeoutMs = 60_000): Promise<Frame> {
		const id = `c${++this.#nextId}`;
		const response = this.waitFor(
			candidate => candidate.type === "response" && candidate.id === id && candidate.session === session,
			timeoutMs,
			`response to ${String(frame.type)} of ${session}`,
		);
		this.send({ ...frame, id, session });
		return response;
	}

	/** Frames of one session, in order. */
	framesOf(session: string): Frame[] {
		return this.frames.filter(frame => frame.session === session);
	}

	/** Sends a prompt and resolves once that session's turn ended (`agent_end` that does not continue). */
	async prompt(session: string, message: string, timeoutMs = 60_000): Promise<Frame[]> {
		const before = this.frames.length;
		const response = await this.command(session, { type: "prompt", message });
		if (response.success !== true) throw new Error(`prompt refused: ${JSON.stringify(response)}`);
		await this.waitFor(
			frame =>
				frame.session === session &&
				frame.type === "agent_end" &&
				frame.willContinue !== true &&
				this.frames.indexOf(frame) >= before,
			timeoutMs,
			`agent_end of ${session}`,
		);
		return this.frames.slice(before).filter(frame => frame.session === session);
	}

	/** Ends the engine: closes stdin (the shard ends every session) and waits for exit. */
	async stop(): Promise<number> {
		try {
			this.proc.stdin.end();
		} catch {}
		const timer = setTimeout(() => this.proc.kill("SIGKILL"), 20_000);
		const code = await this.#exited;
		clearTimeout(timer);
		return code;
	}

	kill(signal: NodeJS.Signals | number = "SIGKILL"): void {
		this.proc.kill(signal);
	}
}
