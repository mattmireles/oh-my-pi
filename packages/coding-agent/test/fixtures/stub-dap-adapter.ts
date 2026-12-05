// Minimal Debug Adapter Protocol server over stdio (Content-Length framed). Enough for launch, threads, terminate.
let seq = 1;
const send = (message: Record<string, unknown>) => {
	const body = Buffer.from(JSON.stringify({ seq: seq++, ...message }), "utf8");
	process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "latin1"), body]));
};
const respond = (request: { seq: number; command: string }, body: Record<string, unknown> = {}) =>
	send({ type: "response", request_seq: request.seq, success: true, command: request.command, body });
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd < 0) return;
		const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString("latin1"))?.[1]);
		if (buffer.length < headerEnd + 4 + length) return;
		const request = JSON.parse(buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8"));
		buffer = buffer.subarray(headerEnd + 4 + length);
		switch (request.command) {
			case "initialize":
				respond(request, { supportsConfigurationDoneRequest: true });
				send({ type: "event", event: "initialized" });
				break;
			case "threads":
				respond(request, { threads: [{ id: 1, name: "stub-thread" }] });
				break;
			case "disconnect":
			case "terminate":
				respond(request);
				setTimeout(() => process.exit(0), 10);
				break;
			default:
				respond(request);
		}
	}
});
process.stdin.on("end", () => process.exit(0));
