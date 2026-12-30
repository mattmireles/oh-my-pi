/**
 * Executor path for policy-selected native Antigravity subagents (`harness: "antigravity"`).
 *
 * Keeps `task/executor.ts` thin: `runSubprocess` dispatches here before worker-pool placement
 * whenever `managedAuthorization.harness === "antigravity"`. Sends one session-scoped
 * `host_exec_request { op: "run" }` and converts the terminal `host_exec_reply` back into a
 * typed `SingleResult` with honest `runtime-readback` evidence.
 *
 * Cross-file callers: `task/executor.ts`.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildOutputValidator, summarizeValidationFailure } from "../../tools/output-schema-validator";
import type { ExecutorOptions } from "../executor";
import type { SingleResult, StructuredSubagentSchemaMode, StructuredSubagentSchemaSource } from "../task-details";
import { isAntigravityQuotaNotice } from "./evidence";
import { managedRootById } from "./roots";
import { canonicalReviewUnavailableReason } from "./types";

function tryParseJsonCandidate(text: string): unknown | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
		if (!fence?.[1]) return undefined;
		try {
			return JSON.parse(fence[1].trim());
		} catch {
			return undefined;
		}
	}
}

function composeHostExecPrompt(options: ExecutorOptions, readOnly: boolean, effectiveCwd: string): string {
	const parts: string[] = [];
	const systemPrompt = options.agent.systemPrompt?.trim();
	if (systemPrompt) {
		parts.push(`<role_instructions>\n${systemPrompt}\n</role_instructions>`);
	}
	if (options.context?.trim()) {
		parts.push(`<shared_context>\n${options.context.trim()}\n</shared_context>`);
	}
	if (options.planReference?.content?.trim()) {
		parts.push(
			`<plan_reference path="${options.planReference.path}">\n${options.planReference.content.trim()}\n</plan_reference>`,
		);
	}
	parts.push(
		readOnly
			? [
					"<execution_boundary>",
					"You are running as a read-only native Antigravity subagent.",
					"Do not edit files, do not run shell commands, and do not delegate to subagents.",
					"Inspect the repository using read/search tools only, then return your final answer directly.",
					"</execution_boundary>",
				].join("\n")
			: [
					"<execution_boundary>",
					`You are running as a native Antigravity coding subagent in workspace ${effectiveCwd}.`,
					"You may inspect files, edit files, and run commands inside your workspace.",
					"Do not modify files outside your workspace and do not delegate to subagents.",
					"Finish with a concise summary of changes and verification results.",
					"</execution_boundary>",
				].join("\n"),
	);
	if (options.outputSchema !== undefined) {
		const { jsonSchema, normalized } = buildOutputValidator(options.outputSchema);
		parts.push(
			[
				"<output_schema>",
				"Return ONLY valid JSON matching the schema below (no prose outside JSON):",
				JSON.stringify(jsonSchema ?? normalized, null, 2),
				"</output_schema>",
			].join("\n"),
		);
	}
	parts.push(options.task);
	return parts.join("\n\n");
}

/** The result of a child that never produced one. */
export function baseFailure(options: ExecutorOptions, startedAt: number, error: string, aborted = false): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		assignment: options.assignment,
		description: options.description,
		exitCode: 1,
		output: "",
		stderr: error,
		truncated: false,
		durationMs: Date.now() - startedAt,
		tokens: 0,
		requests: 0,
		modelOverride: options.modelOverride,
		modelRole: options.modelRole,
		error,
		...(aborted ? { aborted: true, abortReason: error } : {}),
	};
}

/** Validate raw JSON (or a single fenced JSON block) against `outputSchema` for a native Antigravity reply. */
export function validateNativeAgyStructuredOutput(
	rawOutput: string,
	outputSchema: unknown,
	mode: StructuredSubagentSchemaMode = "strict",
	source: StructuredSubagentSchemaSource = "agent",
): { structuredOutput: NonNullable<SingleResult["structuredOutput"]>; error?: string } {
	const parsed = tryParseJsonCandidate(rawOutput);
	if (parsed === undefined) {
		const message = "Native Antigravity output is not valid JSON matching the required output schema.";
		return {
			structuredOutput: { source, mode, status: "invalid", error: message },
			...(mode === "strict" ? { error: message } : {}),
		};
	}
	const { validator, error: schemaError } = buildOutputValidator(outputSchema);
	if (schemaError) {
		return {
			structuredOutput: { source, mode, status: "invalid", error: schemaError },
			...(mode === "strict" ? { error: schemaError } : {}),
		};
	}
	if (validator) {
		const check = validator.validate(parsed);
		if (!check.success) {
			const { message: detail } = summarizeValidationFailure(check, parsed, validator.requiredFields);
			return {
				structuredOutput: { source, mode, status: "invalid", data: parsed, error: detail },
				...(mode === "strict" ? { error: detail } : {}),
			};
		}
	}
	return {
		structuredOutput: { source, mode, status: "valid", data: parsed },
	};
}

/** Execute one policy-authorized `harness: "antigravity"` child via the session's `hostExec` bridge. */
export async function runHostExecAntigravitySubprocess(options: ExecutorOptions): Promise<SingleResult> {
	const startedAt = Date.now();
	const auth = options.managedAuthorization;
	if (auth?.kind !== "route" || auth.harness !== "antigravity" || !auth.hostExec) {
		return baseFailure(options, startedAt, "Native Antigravity execution is missing its host authorization.");
	}
	const root = managedRootById(auth.root) ?? managedRootById(options.rootSessionId);
	const hostExec = root?.hostExec;
	if (!root || !hostExec?.isEnabled) {
		return baseFailure(options, startedAt, "Host execution is unavailable for this session.");
	}
	const hostMeta = auth.hostExec;
	if (options.signal?.aborted) {
		hostExec.cancel(hostMeta.requestKey, hostMeta.requestKey);
		return baseFailure(options, startedAt, "Cancelled before start", true);
	}

	let dispatchMarked = false;
	const markDispatch = () => {
		if (dispatchMarked) return;
		dispatchMarked = true;
		options.onFirstChatDispatch?.();
	};

	if (hostMeta.readOnly && options.worktree && options.worktree !== options.cwd) {
		hostExec.cancel(hostMeta.requestKey, hostMeta.requestKey);
		return baseFailure(
			options,
			startedAt,
			"Isolated worktrees are not supported for read-only native Antigravity roles; omit isolated: true.",
		);
	}
	const effectiveCwd = options.worktree ?? options.cwd;
	if (hostMeta.reviewPaths?.length) {
		try {
			const [canonicalEffective, canonicalAuth] = await Promise.all([
				fs.realpath(effectiveCwd).catch(() => path.resolve(effectiveCwd)),
				fs.realpath(auth.cwd).catch(() => path.resolve(auth.cwd)),
			]);
			if (canonicalEffective !== canonicalAuth) {
				hostExec.cancel(hostMeta.requestKey, hostMeta.requestKey);
				return baseFailure(options, startedAt, "Native Antigravity review subject cwd changed before run.");
			}
			for (const reviewPath of hostMeta.reviewPaths) {
				const stat = await fs.stat(reviewPath);
				if (!stat.isDirectory()) {
					throw new Error(`not a directory: ${reviewPath}`);
				}
				await fs.access(reviewPath, fs.constants.R_OK | fs.constants.X_OK);
				await fs.readdir(reviewPath);
				const resolved = await fs.realpath(reviewPath);
				if (resolved !== reviewPath) {
					throw new Error(`ambiguous alias changed target: ${reviewPath}`);
				}
			}
		} catch (error) {
			hostExec.cancel(hostMeta.requestKey, hostMeta.requestKey);
			const detail = error instanceof Error ? error.message : String(error);
			return baseFailure(options, startedAt, `Authorized review path validation failed before run: ${detail}`);
		}
	}
	let childAssigned = false;
	let assignChildTask: Promise<void> | undefined;
	const ensureChildAssigned = (nativeSessionId: string | undefined): Promise<void> | undefined => {
		if (!auth.journalAttempt || !nativeSessionId || childAssigned) return assignChildTask;
		childAssigned = true;
		assignChildTask = root.journal.assignChild(auth.journalAttempt, options.id, nativeSessionId);
		return assignChildTask;
	};
	try {
		const reply = await hostExec.run(
			{
				requestKey: hostMeta.requestKey,
				childId: options.id,
				...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
				root: auth.root,
				call: auth.call,
				item: auth.item,
				attempt: auth.attempt,
				agent: auth.agent,
				...(options.description ? { description: options.description } : {}),
				route: auth.route,
				...(auth.level ? { level: auth.level } : {}),
				pool: auth.pool,
				readOnly: hostMeta.readOnly,
				cwd: effectiveCwd,
				...(hostMeta.reviewPaths?.length ? { reviewPaths: [...hostMeta.reviewPaths] } : {}),
				prompt: composeHostExecPrompt(options, hostMeta.readOnly, effectiveCwd),
				...(options.maxRuntimeMs && options.maxRuntimeMs > 0 ? { maxRuntimeMs: options.maxRuntimeMs } : {}),
			},
			{
				onStarted: frame => {
					if (frame.nativeSessionId) {
						void ensureChildAssigned(frame.nativeSessionId)?.catch(() => undefined);
					}
					if (frame.spendPossible !== false) {
						markDispatch();
					}
				},
			},
			options.signal,
		);
		if (reply.spendPossible) markDispatch();
		if (reply.nativeSessionId) {
			await ensureChildAssigned(reply.nativeSessionId);
		} else if (assignChildTask) {
			await assignChildTask;
		}

		const output = reply.output ?? "";
		let exitCode = reply.status === "completed" && !reply.error ? 0 : 1;
		const aborted = reply.status === "cancelled";
		let error =
			reply.status === "completed" && !reply.error
				? undefined
				: (reply.error ?? (aborted ? "Cancelled" : `Native Antigravity run ${reply.status}`));

		if (exitCode === 0 && output.trim() && isAntigravityQuotaNotice(output)) {
			exitCode = 1;
			error = "Antigravity quota reached.";
		}

		let structuredOutput: SingleResult["structuredOutput"];
		if (exitCode === 0 && options.outputSchema !== undefined) {
			const validated = validateNativeAgyStructuredOutput(
				output,
				options.outputSchema,
				options.outputSchemaMode,
				options.outputSchemaSource,
			);
			structuredOutput = validated.structuredOutput;
			if (validated.error) {
				exitCode = 1;
				error = validated.error;
			}
		}

		const usage = reply.usage;
		const tokens = usage ? usage.input + usage.output : 0;
		const hasAnyUsage =
			usage !== undefined &&
			(usage.requests > 0 || usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0);
		const confirmedPreSpendReason =
			reply.status === "failed" &&
			reply.spendPossible === false &&
			!dispatchMarked &&
			options.signal?.aborted !== true &&
			!hasAnyUsage &&
			!reply.served &&
			!reply.diffs?.length &&
			reply.preSpendUnavailable === true
				? canonicalReviewUnavailableReason(reply.unavailableReason)
				: undefined;
		const managedEvidence =
			reply.nativeSessionId || reply.configuredRoute || confirmedPreSpendReason !== undefined
				? {
						sessionId: reply.nativeSessionId ?? "",
						served: reply.served
							? {
									route: reply.served.route,
									...(reply.served.level ? { level: reply.served.level } : {}),
									...(reply.served.pool !== undefined ? { pool: reply.served.pool } : {}),
									attestation: reply.served.attestation,
									...(reply.served.rawStopReason !== undefined
										? { rawStopReason: reply.served.rawStopReason }
										: {}),
									...(reply.served.isFallback !== undefined ? { isFallback: reply.served.isFallback } : {}),
								}
							: null,
						...(reply.configuredRoute ? { configuredRoute: reply.configuredRoute } : {}),
						...(confirmedPreSpendReason !== undefined
							? { preSpendUnavailable: true as const, unavailableReason: confirmedPreSpendReason }
							: {}),
					}
				: undefined;

		return {
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			task: options.task,
			assignment: options.assignment,
			description: options.description,
			exitCode,
			output,
			stderr: error ?? "",
			truncated: false,
			durationMs: Date.now() - startedAt,
			tokens,
			requests: usage?.requests ?? (reply.spendPossible ? 1 : 0),
			...(usage
				? {
						usage: {
							input: usage.input,
							output: usage.output,
							cacheRead: usage.cacheRead,
							cacheWrite: usage.cacheWrite,
							totalTokens: tokens,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					}
				: {}),
			modelOverride: options.modelOverride,
			modelRole: options.modelRole,
			...(error !== undefined ? { error } : {}),
			...(aborted ? { aborted: true, abortReason: error ?? "Cancelled" } : {}),
			...(managedEvidence ? { managedEvidence } : {}),
			...(structuredOutput ? { structuredOutput } : {}),
			...(reply.diffs?.length ? { hostExecDiffs: reply.diffs } : {}),
		};
	} catch (error) {
		// Once `hostExec.run` was dispatched, any transport/disconnect rejection is spend-unknown.
		markDispatch();
		const message = error instanceof Error ? error.message : String(error);
		const aborted = options.signal?.aborted === true;
		return baseFailure(options, startedAt, message, aborted);
	}
}
