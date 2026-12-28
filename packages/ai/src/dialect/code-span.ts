/**
 * Markdown code the model has written in visible text, tracked so re-spelled
 * template tokens it quotes (`` `<｜tool_calls_begin｜>` ``) stay prose. `fence`
 * is the backtick run that opened the current span or block (0 outside code),
 * `run` a backtick run still being read, `newline` whether the last
 * non-blank character was a line break.
 */
interface CodeState {
	readonly fence: number;
	readonly run: number;
	readonly newline: boolean;
	readonly indent: number;
}
export const OUTSIDE_CODE: CodeState = { fence: 0, run: 0, newline: false, indent: 0 };
const BACKTICK = 0x60;
const LINE_FEED = 0x0a;

/** A finished backtick run opens code, or closes it when it matches the opening run. */
export function settleBacktickRun(fence: number, run: number): number {
	if (run === 0) return fence;
	if (fence === 0) return run;
	return run === fence ? 0 : fence;
}

export function advanceCodeState(state: CodeState, text: string): CodeState {
	let { fence, run, newline, indent } = state;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === BACKTICK) {
			// Inside a block only a line-leading run can close the fence.
			if (fence < 3 || (indent >= 0 && indent <= 3)) run++;
			newline = false;
			continue;
		}
		if (fence >= 3 && run >= fence) fence = 0;
		else fence = settleBacktickRun(fence, run);
		if (run > 0) indent = -1;
		run = 0;
		if (c === LINE_FEED) {
			indent = 0;
			// A blank line ends the paragraph and any inline span left open in it.
			if (newline && fence < 3) fence = 0;
			newline = true;
		} else {
			indent = indent >= 0 && c === 32 ? indent + 1 : -1;
			if (!/\s/.test(text[i]!)) newline = false;
		}
	}
	return { fence, run, newline, indent };
}

interface InlineSpanProbe {
	readonly fence: number;
	run: number;
	newline: boolean;
}

/**
 * Whether an inline span opened by a `fence`-long backtick run closes in
 * `text` before its paragraph ends. Markdown renders an unmatched run as plain
 * text, so only a closed span is code. `undefined` until the stream decides.
 */
function inlineSpanCloses(probe: InlineSpanProbe, text: string, from: number, final: boolean): boolean | undefined {
	const { fence } = probe;
	let { run, newline } = probe;
	for (let i = from; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c === BACKTICK) {
			run++;
			newline = false;
			continue;
		}
		if (run === fence) return true;
		run = 0;
		if (c === LINE_FEED) {
			if (newline) return false;
			newline = true;
		} else if (!/\s/.test(text[i]!)) {
			newline = false;
		}
	}
	probe.run = run;
	probe.newline = newline;
	return final ? run === fence : undefined;
}

/** DeepSeek and Kimi hold a possible inline example until a matching run or paragraph end. */
export class CodeSpanProbe {
	#pending?: InlineSpanProbe;

	quoted(code: CodeState, buffer: string, afterToken: number, final: boolean): boolean | undefined {
		const fence = settleBacktickRun(code.fence, code.run);
		if (fence === 0 || fence >= 3) return fence >= 3;
		const probe = { fence, run: 0, newline: false };
		const closed = inlineSpanCloses(probe, buffer, afterToken, final);
		if (closed === undefined) this.#pending = probe;
		return closed;
	}

	/** Scan only the new chunk while waiting, not the whole buffered paragraph. */
	waiting(text: string, final = false): boolean {
		if (!this.#pending) return false;
		if (!final && inlineSpanCloses(this.#pending, text, 0, false) === undefined) return true;
		this.#pending = undefined;
		return false;
	}
}
