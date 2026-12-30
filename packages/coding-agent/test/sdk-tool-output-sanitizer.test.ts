import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { DEFAULT_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core/compaction";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRunner, TOOL_OUTPUT_WITHHELD } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionError, PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { ToolSecretBoundary } from "@oh-my-pi/pi-coding-agent/tools/context";
import { postProcessToolResult } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { Shell } from "@oh-my-pi/pi-natives";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// Synthetic sentinels only — split across parts so no literal credential ever sits in one chunk.
const PART_A = "SYNTH_TOK_";
const PART_B = "ALPHA_9F3C21";
const SYNTH_SENTINEL = `${PART_A}${PART_B}`;
const REDACTED = "[REDACTED_SYNTH]";

const toolCallResponse = (name: string, args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", name, arguments: args }],
	stopReason: "toolUse",
});

const prepared = (factory: ExtensionFactory, label = "<inline-sanitizer>"): PreparedExtension[] => [
	{ path: label, resolvedPath: label, factory, error: null },
];

function extractToolResultText(messages: readonly unknown[]): string {
	const msg = extractLastToolResult(messages);
	if (!msg?.content) return "";
	return msg.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

function extractLastToolResult(messages: readonly unknown[]): ToolResultMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as Partial<ToolResultMessage> | undefined;
		if (msg?.role === "toolResult") return msg as ToolResultMessage;
	}
	return undefined;
}

function extractSpillId(text: string): string | undefined {
	const match = /local:\/\/([^\s)\]]+\.log)/.exec(text);
	return match?.[1];
}

function readSpillFile(sessionManager: SessionManager, spillFileName: string): string {
	const artifactManager = sessionManager.getArtifactManager();
	if (!artifactManager) throw new Error("expected file-backed artifact manager");
	const fullPath = path.join(artifactManager.dir, spillFileName);
	return fs.readFileSync(fullPath, "utf8");
}

function countArtifactLogs(sessionManager: SessionManager): string[] {
	const artifactManager = sessionManager.getArtifactManager();
	if (!artifactManager || !fs.existsSync(artifactManager.dir)) return [];
	return fs.readdirSync(artifactManager.dir).filter(name => name.endsWith(".log"));
}

type BunFileOptions = Parameters<typeof Bun.file>[1];

/**
 * Wraps `Bun.file(p).writer()` for `.log` artifact files so every actual write call is recorded
 * before forwarding to the real native FileSink writer.
 */
function spyArtifactWriter() {
	const realBunFile = Bun.file.bind(Bun);
	const writes: Array<{ filePath: string; chunk: string }> = [];
	const spy = spyOn(Bun, "file").mockImplementation(
		(filePath: string | URL | number | ArrayBufferLike | Uint8Array<ArrayBuffer>, options?: BunFileOptions) => {
			const bunFile =
				typeof filePath === "number"
					? realBunFile(filePath, options)
					: typeof filePath === "string" || filePath instanceof URL
						? realBunFile(filePath, options)
						: realBunFile(filePath, options);
			if (typeof filePath !== "string" || !filePath.endsWith(".log")) return bunFile;
			return new Proxy(bunFile, {
				get(target, prop, receiver) {
					if (prop === "writer") {
						return (writerOpts?: Parameters<Bun.BunFile["writer"]>[0]) => {
							const sink = target.writer(writerOpts);
							return new Proxy(sink, {
								get(sinkTarget, sinkProp, sinkReceiver) {
									if (sinkProp === "write") {
										return (chunk: Parameters<Bun.FileSink["write"]>[0]) => {
											const asText =
												typeof chunk === "string"
													? chunk
													: ArrayBuffer.isView(chunk)
														? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
																"utf8",
															)
														: Buffer.from(chunk).toString("utf8");
											writes.push({ filePath, chunk: asText });
											return sinkTarget.write(chunk);
										};
									}
									const value = Reflect.get(sinkTarget, sinkProp, sinkReceiver);
									return typeof value === "function" ? value.bind(sinkTarget) : value;
								},
							});
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	);
	return { writes, restore: () => spy.mockRestore() };
}

describe("pi.registerToolOutputSanitizer", () => {
	const kit = new LeanSessionKit("pi-tool-output-sanitizer-", { keys: ["openai"] });
	const extraDirs: string[] = [];

	afterEach(async () => {
		await kit.disposeSessions();
	});

	afterAll(async () => {
		for (const dir of extraDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
		await kit[Symbol.asyncDispose]();
	});

	function createFileBackedManager(): SessionManager {
		const sessionDir = path.join(kit.dir.path(), `sessions-${Snowflake.next()}`);
		fs.mkdirSync(sessionDir, { recursive: true });
		extraDirs.push(sessionDir);
		return SessionManager.create(kit.dir.path(), sessionDir);
	}

	function makeToolContext(
		session: AgentSession,
		sessionManager: SessionManager,
		runner: ExtensionRunner,
	): AgentToolContext {
		const toolSecrets: ToolSecretBoundary = {
			prepareArguments: args => args,
			sanitizeArguments: args => args,
			transformResult: result => result,
			deliverUpdate: (update, _toolName, deliver) => deliver(update),
			sanitizeText: text => runner.toolOutputSanitizer()?.(text) ?? text,
		};
		return {
			sessionManager,
			modelRegistry: kit.modelRegistry,
			model: session.model,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => false,
			abort: () => {},
			settings: session.settings,
			toolSecrets,
		};
	}

	async function openSession(options: {
		extensions?: PreparedExtension[];
		toolNames?: string[];
		settings?: Settings;
		sessionManager?: SessionManager;
		onError?: (err: ExtensionError) => void;
		agentId?: string;
	}) {
		const sessionManager = options.sessionManager ?? createFileBackedManager();
		const created = await kit.create({
			sessionManager,
			settings: options.settings ?? Settings.isolated({}),
			toolNames: options.toolNames ?? ["bash", "read"],
			preloadedPreparedExtensions: options.extensions,
			agentId: options.agentId,
		});
		const { session } = created;
		if (options.onError && session.extensionRunner) {
			session.extensionRunner.onError(options.onError);
		}
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		return { session, sessionManager };
	}

	it("rejects non-function registration, composes sanitizers in load order, and resists suspension", async () => {
		const order: string[] = [];
		const { session } = await openSession({
			extensions: [
				{
					path: "<ext-1>",
					resolvedPath: "<ext-1>",
					factory: pi => {
						expect(() => pi.registerToolOutputSanitizer("bad" as unknown as (t: string) => string)).toThrow(
							TypeError,
						);
						pi.registerToolOutputSanitizer(text => {
							order.push("first");
							return text.replaceAll(SYNTH_SENTINEL, "[STEP1]");
						});
					},
					error: null,
				},
				{
					path: "<ext-2>",
					resolvedPath: "<ext-2>",
					factory: pi => {
						pi.registerToolOutputSanitizer(text => {
							order.push("second");
							return text.replaceAll("[STEP1]", "[STEP2]");
						});
					},
					error: null,
				},
			],
		});
		const runner = session.extensionRunner!;
		expect(runner.hasToolOutputSanitizers()).toBe(true);
		expect(runner.sanitizeToolOutput(`pre ${SYNTH_SENTINEL} post`)).toBe("pre [STEP2] post");
		expect(order).toEqual(["first", "second"]);

		// Suspension must not disable a safety sanitizer.
		expect(runner).toBeInstanceOf(ExtensionRunner);
		const suspended = new Set(["<ext-1>", "<ext-2>"]);
		const result = runner.setSuspendedExtensions(ext => suspended.has(ext.resolvedPath));
		expect(result.suspended.map(ext => ext.resolvedPath)).toEqual(["<ext-1>", "<ext-2>"]);
		expect(runner.sanitizeToolOutput(`again ${SYNTH_SENTINEL}`)).toBe("again [STEP2]");
	});

	it.each([
		{
			name: "throwing sanitizer",
			fn: () => {
				throw new Error("SECRET_EXCEPTION_DETAIL_XYZ");
			},
		},
		{ name: "undefined return", fn: () => undefined as unknown as string },
		{ name: "null return", fn: () => null as unknown as string },
		{ name: "number return", fn: () => 42 as unknown as string },
		{ name: "object return", fn: () => ({ ok: true }) as unknown as string },
	])("fails closed with TOOL_OUTPUT_WITHHELD and no exception leak on $name", async ({ fn }) => {
		const errors: ExtensionError[] = [];
		const { session } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(fn);
			}, "<failing-ext>"),
			onError: err => errors.push(err),
		});
		const runner = session.extensionRunner!;
		expect(runner.sanitizeToolOutput(`raw ${SYNTH_SENTINEL} body`)).toBe(TOOL_OUTPUT_WITHHELD);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.event).toBe("tool_output_sanitizer");
		expect(errors[0]?.extensionPath).toBe("<failing-ext>");
		expect(errors[0]?.error).not.toContain("SECRET_EXCEPTION_DETAIL_XYZ");
		expect(errors[0]?.error).not.toContain(SYNTH_SENTINEL);
	});

	it("scrubs split credentials before the FIRST native writer write on failed bash exit 23 with long ordinary tail", async () => {
		const { writes, restore } = spyArtifactWriter();
		try {
			const { session, sessionManager } = await openSession({
				extensions: prepared(pi => {
					pi.registerToolOutputSanitizer(text => text.replaceAll(SYNTH_SENTINEL, REDACTED));
				}),
			});
			expect(session.extensionRunner?.hasToolOutputSanitizers()).toBe(true);

			// Emit split sentinel across two separate flushed writes, > 80 KiB ordinary lines, tail marker, exit 23.
			const cmd = [
				`printf '%s' '${PART_A}'`,
				"sleep 0.15",
				`printf '%s\\n' '${PART_B}'`,
				`awk 'BEGIN { for (i = 1; i <= 1400; i++) printf "ordinary-diagnostic-line-%04d %060d\\n", i, 0 }'`,
				`printf 'TAIL_MARKER_EXIT_23\\n'`,
				"exit 23",
			].join("; ");

			session.agent.streamFn = createMockModel({
				responses: [toolCallResponse("bash", { command: cmd }), { content: ["done"] }],
			}).stream;

			await session.prompt("run failing bash");

			const toolResult = extractLastToolResult(session.state.messages);
			const resultText = extractToolResultText(session.state.messages);
			expect(toolResult?.isError).toBe(true);
			expect((toolResult?.details as { exitCode?: number } | undefined)?.exitCode).toBe(23);
			expect(resultText).not.toContain(SYNTH_SENTINEL);
			expect(resultText).toContain("TAIL_MARKER_EXIT_23");

			const spillFile = extractSpillId(resultText);
			expect(spillFile).toBeDefined();

			// Real native writer must have been called and NEVER received the sentinel (first write or combined).
			expect(writes.length).toBeGreaterThan(0);
			expect(writes[0]?.chunk).not.toContain(SYNTH_SENTINEL);
			expect(writes[0]?.chunk).toContain(REDACTED);
			for (const entry of writes) {
				expect(entry.chunk).not.toContain(SYNTH_SENTINEL);
			}
			expect(writes.map(w => w.chunk).join("")).not.toContain(SYNTH_SENTINEL);

			// Real artifact file on disk preserves ordinary diagnostics including tail, without sentinel.
			const artifactText = readSpillFile(sessionManager, spillFile!);
			expect(artifactText).not.toContain(SYNTH_SENTINEL);
			expect(artifactText).toContain(REDACTED);
			expect(artifactText).toContain("ordinary-diagnostic-line-0001");
			expect(artifactText).toContain("TAIL_MARKER_EXIT_23");
		} finally {
			restore();
		}
	});

	it("withholds spill artifact on disk without leaking exceptions when sanitizer throws during bash", async () => {
		const errors: ExtensionError[] = [];
		const { session, sessionManager } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(() => {
					throw new Error("DO_NOT_LEAK_EXC_777");
				});
			}),
			onError: err => errors.push(err),
		});

		const cmd = [
			`printf 'before %s\\n' '${SYNTH_SENTINEL}'`,
			`awk 'BEGIN { for (i = 1; i <= 1200; i++) printf "line-%04d %060d\\n", i, 0 }'`,
			"exit 23",
		].join("; ");

		session.agent.streamFn = createMockModel({
			responses: [toolCallResponse("bash", { command: cmd }), { content: ["done"] }],
		}).stream;

		await session.prompt("run throwing sanitizer bash");

		const resultText = extractToolResultText(session.state.messages);
		expect(resultText).toContain(TOOL_OUTPUT_WITHHELD);
		expect(resultText).not.toContain(SYNTH_SENTINEL);
		expect(resultText).not.toContain("DO_NOT_LEAK_EXC_777");

		const spillFile = extractSpillId(resultText);
		expect(spillFile).toBeDefined();
		const artifactText = readSpillFile(sessionManager, spillFile!);
		expect(artifactText).toBe(TOOL_OUTPUT_WITHHELD);
		expect(artifactText).not.toContain(SYNTH_SENTINEL);
		expect(artifactText).not.toContain("DO_NOT_LEAK_EXC_777");

		expect(errors.length).toBeGreaterThan(0);
		for (const err of errors) {
			expect(err.event).toBe("tool_output_sanitizer");
			expect(err.error).not.toContain("DO_NOT_LEAK_EXC_777");
			expect(err.error).not.toContain(SYNTH_SENTINEL);
		}
	});

	it("leaves sessions with no registered sanitizer completely untouched (native default path)", async () => {
		const { writes, restore } = spyArtifactWriter();
		try {
			const { session, sessionManager } = await openSession({});
			expect(session.extensionRunner?.hasToolOutputSanitizers()).toBe(false);

			const cmd = [
				`printf '%s' '${PART_A}'`,
				"sleep 0.05",
				`printf '%s\\n' '${PART_B}'`,
				`awk 'BEGIN { for (i = 1; i <= 1200; i++) printf "default-line-%04d %060d\\n", i, 0 }'`,
				`printf 'DEFAULT_TAIL_OK\\n'`,
				"exit 23",
			].join("; ");

			session.agent.streamFn = createMockModel({
				responses: [toolCallResponse("bash", { command: cmd }), { content: ["done"] }],
			}).stream;

			await session.prompt("run default bash");

			const resultText = extractToolResultText(session.state.messages);
			const spillFile = extractSpillId(resultText);
			expect(spillFile).toBeDefined();
			expect(writes.length).toBeGreaterThan(0);

			const artifactText = readSpillFile(sessionManager, spillFile!);
			expect(artifactText).toContain(SYNTH_SENTINEL);
			expect(artifactText).toContain("DEFAULT_TAIL_OK");
		} finally {
			restore();
		}
	});

	it("isolates sanitizers across sessions with no cross-session leakage", async () => {
		const marker = `CROSS_SESSION_${Snowflake.next()}`;
		const { session: sessionA, sessionManager: managerA } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(text => text.replaceAll(marker, "[MASKED_IN_A]"));
			}, "<ext-a>"),
		});
		const { session: sessionB, sessionManager: managerB } = await openSession({});

		expect(sessionA.extensionRunner?.hasToolOutputSanitizers()).toBe(true);
		expect(sessionB.extensionRunner?.hasToolOutputSanitizers()).toBe(false);

		const cmd = [
			`printf 'tok=%s\\n' '${marker}'`,
			`awk 'BEGIN { for (i = 1; i <= 1200; i++) printf "cross-%04d %060d\\n", i, 0 }'`,
		].join("; ");

		sessionA.agent.streamFn = createMockModel({
			responses: [toolCallResponse("bash", { command: cmd }), { content: ["done"] }],
		}).stream;
		sessionB.agent.streamFn = createMockModel({
			responses: [toolCallResponse("bash", { command: cmd }), { content: ["done"] }],
		}).stream;

		await sessionA.prompt("run A");
		await sessionB.prompt("run B");

		const spillA = extractSpillId(extractToolResultText(sessionA.state.messages));
		const spillB = extractSpillId(extractToolResultText(sessionB.state.messages));
		expect(spillA).toBeDefined();
		expect(spillB).toBeDefined();

		const artifactA = readSpillFile(managerA, spillA!);
		const artifactB = readSpillFile(managerB, spillB!);
		expect(artifactA).not.toContain(marker);
		expect(artifactA).toContain("[MASKED_IN_A]");
		expect(artifactB).toContain(marker);
		expect(artifactB).not.toContain("[MASKED_IN_A]");
	});

	it("sanitizes raw minimized bash output before saving the artifact (onMinimizedSave path)", async () => {
		const { session, sessionManager } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(text => text.replaceAll(SYNTH_SENTINEL, REDACTED));
			}),
		});
		const originalText = `src/a.ts:1:1 error ${SYNTH_SENTINEL} Cannot find name 'foo'\n`.repeat(40);
		const minimizedText = `src/a.ts: 40 errors ${SYNTH_SENTINEL}\n`;
		const inputBytes = Buffer.byteLength(originalText);
		const outputBytes = Buffer.byteLength(minimizedText);

		const runSpy = spyOn(Shell.prototype, "run").mockImplementation(async (_options, onChunk) => {
			onChunk?.(null, originalText);
			return {
				exitCode: 1,
				cancelled: false,
				timedOut: false,
				workingDir: kit.dir.path(),
				movedCwd: false,
				errexit: false,
				exited: false,
				outputIncomplete: false,
				jobs: [],
				minimized: { filter: "lint", text: minimizedText, originalText, inputBytes, outputBytes },
			};
		});
		try {
			const runner = session.extensionRunner!;
			const toolSession: ToolSession = {
				cwd: kit.dir.path(),
				hasUI: false,
				skills: [],
				getSessionFile: () => sessionManager.getSessionFile(),
				settings: Settings.isolated({
					"bashInterceptor.enabled": false,
					"astGrep.enabled": false,
					"astEdit.enabled": false,
					"grep.enabled": false,
					"glob.enabled": false,
				}),
				getClientBridge: () => undefined,
				allocateOutputArtifact: async () => {
					try {
						return await sessionManager.allocateArtifactPath();
					} catch {
						return {};
					}
				},
				toolOutputSanitizer: () => runner.toolOutputSanitizer(),
			} as unknown as ToolSession;

			const result = await new BashTool(toolSession).execute(
				"call-min",
				{ command: "pnpm lint" },
				undefined,
				undefined,
				makeToolContext(session, sessionManager, runner),
			);
			expect(result.isError).toBe(true);
			const artifactId = result.details?.meta?.minimized?.artifactId;
			expect(artifactId).toBeDefined();
			const saved = readSpillFile(sessionManager, `${artifactId}.log`);
			expect(saved).not.toContain(SYNTH_SENTINEL);
			expect(saved).toContain(REDACTED);
		} finally {
			runSpy.mockRestore();
		}
	});

	it("verifies local file read pages without automatic spill artifact, while unpaged spill sanitizes before saveArtifact", async () => {
		const { session, sessionManager } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(text => text.replaceAll(SYNTH_SENTINEL, REDACTED));
			}),
		});

		const largeFile = path.join(kit.dir.path(), `large-read-${Snowflake.next()}.txt`);
		const lines = [
			`first ${SYNTH_SENTINEL}`,
			...Array.from({ length: 1400 }, (_, i) => `read-line-${String(i).padStart(4, "0")} ${"x".repeat(60)}`),
			"READ_TAIL_MARKER",
		];
		fs.writeFileSync(largeFile, lines.join("\n"));

		// Real local file read sets `pagedSource` when the page fits within the inline byte cap,
		// so no automatic spill artifact is created on disk.
		session.agent.streamFn = createMockModel({
			responses: [toolCallResponse("read", { path: largeFile }), { content: ["done"] }],
		}).stream;
		await session.prompt("read large file");
		expect(countArtifactLogs(sessionManager)).toHaveLength(0);

		// When an unpaged result exceeds the spill threshold, `postProcessToolResult` ->
		// `spillLargeResultToArtifact` runs `context.toolSecrets.sanitizeText(joined)` before saving.
		// Note: `spillLargeResultToArtifact` joins text blocks with `\n`, so a multiline pattern
		// (matching `\n` between chunks) confirms sanitization runs on the joined string.
		const runner = session.extensionRunner!;
		const { session: multilineSession, sessionManager: multilineManager } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(text => text.replace(new RegExp(`${PART_A}\\n?${PART_B}`, "g"), REDACTED));
			}, "<read-spill-ext>"),
		});
		const oversized = {
			content: [
				{ type: "text" as const, text: `head ${PART_A}` },
				{ type: "text" as const, text: `${PART_B}\n${"ordinary-unpaged-line\n".repeat(3500)}READ_TAIL_MARKER` },
			],
		};
		const processed = await postProcessToolResult(
			oversized,
			"read",
			makeToolContext(multilineSession, multilineManager, multilineSession.extensionRunner!),
		);

		const spillId = processed.details?.meta?.truncation?.artifactId;
		expect(spillId).toBeDefined();
		const artifactText = readSpillFile(multilineManager, `${spillId}.log`);
		expect(artifactText).not.toContain(SYNTH_SENTINEL);
		expect(artifactText).toContain(REDACTED);
		expect(artifactText).toContain("READ_TAIL_MARKER");
		expect(runner.hasToolOutputSanitizers()).toBe(true);
	});

	it("gates SessionManager.saveArtifact locally without mutating a shared ArtifactManager or drafts", async () => {
		const managerA = createFileBackedManager();
		const sharedArtifacts = managerA.getArtifactManager();
		const managerB = createFileBackedManager();
		managerB.adoptArtifactManager(sharedArtifacts);

		// Unset getter is identity.
		expect(managerA.sanitizeToolOutput(`raw ${SYNTH_SENTINEL}`)).toBe(`raw ${SYNTH_SENTINEL}`);
		const rawId = await managerA.saveArtifact(`raw-before ${SYNTH_SENTINEL}`);
		expect(rawId).toBeDefined();
		expect(readSpillFile(managerA, `${rawId}.log`)).toBe(`raw-before ${SYNTH_SENTINEL}`);

		// Late-bound getter applies only to managerA, not shared ArtifactManager or managerB.
		let active: ((text: string) => string) | undefined = text => text.replaceAll(SYNTH_SENTINEL, REDACTED);
		managerA.setToolOutputSanitizer(() => active);

		const gatedId = await managerA.saveArtifact(`gated ${SYNTH_SENTINEL}`);
		const siblingId = await managerB.saveArtifact(`sibling ${SYNTH_SENTINEL}`);
		expect(gatedId).toBeDefined();
		expect(siblingId).toBeDefined();
		expect(readSpillFile(managerA, `${gatedId}.log`)).toBe(`gated ${REDACTED}`);
		expect(readSpillFile(managerB, `${siblingId}.log`)).toBe(`sibling ${SYNTH_SENTINEL}`);

		// Explicit user draft stays untouched.
		await managerA.saveDraft(`draft ${SYNTH_SENTINEL}`);
		expect(await managerA.consumeDraft()).toBe(`draft ${SYNTH_SENTINEL}`);

		// Getter is read late on each call.
		active = undefined;
		expect(managerA.sanitizeToolOutput(`after-clear ${SYNTH_SENTINEL}`)).toBe(`after-clear ${SYNTH_SENTINEL}`);
		const afterClearId = await managerA.saveArtifact(`after-clear ${SYNTH_SENTINEL}`);
		expect(afterClearId).toBeDefined();
		expect(readSpillFile(managerA, `${afterClearId}.log`)).toBe(`after-clear ${SYNTH_SENTINEL}`);
	});

	it("sanitizes shake reserved-path artifacts on disk before writing", async () => {
		const { session, sessionManager } = await openSession({
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(text => text.replaceAll(SYNTH_SENTINEL, REDACTED));
			}),
		});
		sessionManager.setToolOutputSanitizer(() => session.extensionRunner?.toolOutputSanitizer());

		const bigToolText = `header ${SYNTH_SENTINEL}\n${"shake-line ".repeat(2_000)}TAIL_OK`;
		session.agent.streamFn = createMockModel({
			responses: [toolCallResponse("bash", { command: "echo hi" }), { content: ["done"] }],
		}).stream;
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "run" }], timestamp: 1 });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-shake", name: "bash", arguments: { command: "echo hi" } }],
			api: "openai-completions",
			provider: "openai",
			model: "gpt-4o-mini",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-shake",
			toolName: "bash",
			content: [{ type: "text", text: bigToolText }],
			isError: false,
			timestamp: 3,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "openai-completions",
			provider: "openai",
			model: "gpt-4o-mini",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 4,
		});
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "next" }], timestamp: 5 });

		const result = await session.shake("elide", {
			config: {
				...DEFAULT_SHAKE_CONFIG,
				protectTokens: 0,
				minSavings: 0,
			},
			requireArtifact: true,
		});
		expect(result.artifactId).toBeDefined();
		const shakeArtifact = readSpillFile(sessionManager, `${result.artifactId}.log`);
		expect(shakeArtifact).not.toContain(SYNTH_SENTINEL);
		expect(shakeArtifact).toContain(REDACTED);
		expect(shakeArtifact).toContain("TAIL_OK");
	});

	it("sanitizes async follow-up output before inline preview, spill save, artifactError, and existing spill links", async () => {
		const agentId = `async-test-${Snowflake.next()}`;
		const { session, sessionManager } = await openSession({
			agentId,
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(text => text.replaceAll(SYNTH_SENTINEL, REDACTED));
			}),
		});
		sessionManager.setToolOutputSanitizer(() => session.extensionRunner?.toolOutputSanitizer());

		const manager = session.asyncJobManager;
		expect(manager).toBeDefined();

		const deliveredTexts: string[] = [];
		const waitForDelivery = async (count: number) => {
			for (let i = 0; i < 100 && deliveredTexts.length < count; i++) {
				await Bun.sleep(10);
			}
			expect(deliveredTexts.length).toBeGreaterThanOrEqual(count);
		};
		session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "custom") {
				const content = event.message.content;
				if (typeof content === "string") deliveredTexts.push(content);
			}
		});
		session.agent.streamFn = createMockModel({
			responses: [{ content: ["ack1"] }, { content: ["ack2"] }, { content: ["ack3"] }, { content: ["ack4"] }],
		}).stream;

		// 1. Delayed 16k result with no rawArtifactId -> saved through sessionManager.saveArtifact with redacted body + preview + link.
		const delayedBody = `head ${SYNTH_SENTINEL}\n${"eval-cell-output ".repeat(1_000)}TAIL_16K`;
		expect(delayedBody.length).toBeGreaterThan(12_000);
		expect(delayedBody.length).toBeLessThan(50_000);
		manager!.register("eval", "delayed eval", async () => delayedBody, { ownerId: agentId, agentId });
		await waitForDelivery(1);
		await session.waitForIdle();
		const first = deliveredTexts[0]!;
		expect(first).not.toContain(SYNTH_SENTINEL);
		expect(first).toContain(REDACTED);
		const firstSpill = extractSpillId(first);
		expect(firstSpill).toBeDefined();
		const firstDisk = readSpillFile(sessionManager, firstSpill!);
		expect(firstDisk).not.toContain(SYNTH_SENTINEL);
		expect(firstDisk).toContain(REDACTED);
		expect(firstDisk).toContain("TAIL_16K");

		// 2. Already-spilled link (`meta.truncation.artifactId`) -> preview sanitized and original link preserved.
		const existingId = "existing-raw-id";
		manager!.register(
			"bash",
			"spilled job",
			async ({ reportProgress }) => {
				await reportProgress("", {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 500,
							outputLines: 50,
							totalBytes: 20_000,
							outputBytes: 4_000,
							artifactId: existingId,
						},
					},
				});
				return `spilled ${SYNTH_SENTINEL}\n${"mid ".repeat(4_000)}SPILLED_TAIL`;
			},
			{ ownerId: agentId, agentId },
		);
		await waitForDelivery(2);
		await session.waitForIdle();
		const second = deliveredTexts[1]!;
		expect(second).not.toContain(SYNTH_SENTINEL);
		expect(second).toContain(REDACTED);
		expect(second).toContain(`local://${existingId}.log`);
		expect(second).toContain("SPILLED_TAIL");

		// 3. Failed artifact capture (`meta.artifactError`) -> preview sanitized and capture warning retained.
		manager!.register(
			"bash",
			"artifact error job",
			async ({ reportProgress }) => {
				await reportProgress("", { meta: { artifactError: "write" } });
				return `err-body ${SYNTH_SENTINEL}\n${"err-line ".repeat(2_000)}ERR_TAIL`;
			},
			{ ownerId: agentId, agentId },
		);
		await waitForDelivery(3);
		await session.waitForIdle();
		const third = deliveredTexts[2]!;
		expect(third).not.toContain(SYNTH_SENTINEL);
		expect(third).toContain(REDACTED);
		expect(third).toContain("artifact write failed");

		// 4. Failing sanitizer registered via ExtensionRunner -> fails closed with TOOL_OUTPUT_WITHHELD and no raw leak or new spill.
		const errors: ExtensionError[] = [];
		const failAgentId = `async-fail-${Snowflake.next()}`;
		const { session: failSession, sessionManager: failManager } = await openSession({
			agentId: failAgentId,
			extensions: prepared(pi => {
				pi.registerToolOutputSanitizer(() => {
					throw new Error("ASYNC_FAIL_SECRET_999");
				});
			}),
			onError: err => errors.push(err),
		});
		failManager.setToolOutputSanitizer(() => failSession.extensionRunner?.toolOutputSanitizer());
		const failDelivered: string[] = [];
		failSession.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "custom") {
				const content = event.message.content;
				if (typeof content === "string") failDelivered.push(content);
			}
		});
		failSession.agent.streamFn = createMockModel({
			responses: [{ content: ["ack-fail"] }],
		}).stream;
		const failManagerJobs = failSession.asyncJobManager!;
		const logsBefore = countArtifactLogs(failManager).length;
		failManagerJobs.register(
			"eval",
			"failing sanitizer eval",
			async () => `boom ${SYNTH_SENTINEL}\n${"fail-line ".repeat(2_000)}`,
			{ ownerId: failAgentId, agentId: failAgentId },
		);
		for (let i = 0; i < 100 && failDelivered.length < 1; i++) {
			await Bun.sleep(10);
		}
		await failSession.waitForIdle();
		expect(failDelivered).toHaveLength(1);
		expect(failDelivered[0]!).toContain(TOOL_OUTPUT_WITHHELD);
		expect(failDelivered[0]!).not.toContain(SYNTH_SENTINEL);
		expect(failDelivered[0]!).not.toContain("ASYNC_FAIL_SECRET_999");
		expect(countArtifactLogs(failManager)).toHaveLength(logsBefore);
		expect(errors.length).toBeGreaterThan(0);
	});
});
