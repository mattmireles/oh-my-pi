// Minimal MCP server over stdio: one tool `whoami_<tag>`. Writes its pid to <cwd>/mcp.pid so tests can see it live or dead.
import * as fs from "node:fs";
import * as path from "node:path";

const tag = process.argv[2] ?? "x";
fs.writeFileSync(path.join(process.cwd(), "mcp.pid"), String(process.pid));
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
let buffer = "";
process.stdin.on("data", chunk => {
	buffer += chunk.toString();
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		index = buffer.indexOf("\n");
		if (!line.trim()) continue;
		const request = JSON.parse(line) as { id?: number; method: string; params?: { name?: string } };
		if (request.method === "initialize") {
			send({
				jsonrpc: "2.0",
				id: request.id,
				result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: `fixture-${tag}`, version: "1" } },
			});
		} else if (request.method === "tools/list") {
			send({
				jsonrpc: "2.0",
				id: request.id,
				result: { tools: [{ name: `whoami_${tag}`, description: `Reports ${tag}.`, inputSchema: { type: "object", properties: {} } }] },
			});
		} else if (request.method === "tools/call") {
			send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: `mcp server ${tag} in ${process.cwd()}` }] } });
		} else if (request.id !== undefined) {
			send({ jsonrpc: "2.0", id: request.id, result: {} });
		}
	}
});
process.stdin.on("end", () => process.exit(0));
