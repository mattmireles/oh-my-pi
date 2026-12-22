import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

const SRC = path.resolve(import.meta.dir, "../src");

/** Spawns an isolated RPC worker with mocked HTTPS models endpoints and `OMP_NO_AMBIENT_KEYS=1`. */
async function spawnLoginRpc(temp: TempDir, fixtureScript: string) {
	await Bun.write(temp.join("rpc-fixture.ts"), fixtureScript);
	return Bun.spawn([process.execPath, temp.join("rpc-fixture.ts")], {
		cwd: temp.path(),
		env: {
			PATH: Bun.env.PATH,
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
			PI_TEST_RUNTIME: "1",
			OMP_NO_AMBIENT_KEYS: "1",
			CRUSOE_API_KEY: "crusoe_AMBIENT_SHOULD_NOT_LOAD",
			FIREWORKS_API_KEY: "fw_AMBIENT_SHOULD_NOT_LOAD",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
}

function createClient(child: Bun.Subprocess<"pipe", "pipe", "pipe">, onDialog: (frame: Frame) => object | undefined) {
	const waiters = new Map<string, (frame: Frame) => void>();
	const observedFrames: string[] = [];
	const stderrPromise = new Response(child.stderr).text();
	const reader = (async () => {
		for await (const raw of readJsonl<unknown>(child.stdout)) {
			observedFrames.push(JSON.stringify(raw));
			if (!isRecord(raw)) continue;
			if (raw.type === "extension_ui_request" && typeof raw.id === "string") {
				const reply = onDialog(raw);
				if (reply !== undefined) {
					child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: raw.id, ...reply })}\n`);
					await child.stdin.flush();
				}
			} else if (raw.type === "response" && typeof raw.id === "string") {
				waiters.get(raw.id)?.(raw);
				waiters.delete(raw.id);
			}
		}
	})();
	let nextId = 0;
	return {
		observedFrames,
		async waitForReady(): Promise<void> {
			// Poll until the reader sees any response by sending a lightweight command after spawn.
			await Bun.sleep(10);
		},
		request(command: object): Promise<Frame> {
			const id = `req-${++nextId}`;
			return new Promise(resolve => {
				waiters.set(id, resolve);
				child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
				void child.stdin.flush();
			});
		},
		async close(): Promise<{ exitCode: number; stderr: string }> {
			child.stdin.end();
			await reader;
			const exitCode = await child.exited;
			return { exitCode, stderr: await stderrPromise };
		},
	};
}

function runtimeSource(mode: "accept" | "echo-401"): string {
	const fetchBody =
		mode === "accept"
			? `
  if (url === "https://api.inference.crusoecloud.com/v1/models") {
    return Response.json({ data: [] });
  }
  if (url.startsWith("https://api.fireworks.ai/v1/accounts/fireworks/models")) {
    return Response.json({ models: [] });
  }
  throw new Error("Unexpected network request during Phase 1 login test: " + url);
`
			: `
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const token = auth.replace(/^Bearer\\s+/i, "");
  return new Response(JSON.stringify({ error: "rejected " + token }), { status: 401 });
`;
	return `
import { createAgentSession, Settings } from ${JSON.stringify(path.join(SRC, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(SRC, "modes/rpc/rpc-mode.ts"))};
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  ${fetchBody}
};
const { session } = await createAgentSession({
  cwd: process.cwd(),
  toolNames: [],
  enableMCP: false,
  enableLsp: false,
  disableExtensionDiscovery: true,
  settings: Settings.isolated({ "compaction.enabled": false }),
});
await runRpcMode(session);
`;
}

describe("RPC direct DeepSeek provider login", () => {
	it("lists Crusoe and Fireworks, ignores ambient keys, persists across restart, and logs out cleanly", async () => {
		await using temp = await TempDir.create("rpc-direct-deepseek-");
		const crusoeKey = "crusoe_RPC_TEST_ONLY_KEY";
		const fireworksKey = "fw_RPC_TEST_ONLY_KEY";
		const secrets: Record<string, string> = {
			crusoe: crusoeKey,
			fireworks: fireworksKey,
		};
		let activeProvider = "";

		const child1 = await spawnLoginRpc(temp, runtimeSource("accept"));
		const rpc1 = createClient(child1, frame => {
			if (frame.method === "input") return { value: secrets[activeProvider] };
			return undefined;
		});
		try {
			const listed = await rpc1.request({ type: "get_login_providers" });
			expect(listed.success).toBe(true);
			const providers = ((listed.data as Frame).providers as Frame[]) ?? [];
			expect(providers).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "crusoe", available: true, authenticated: false }),
					expect.objectContaining({ id: "fireworks", available: true, authenticated: false }),
				]),
			);

			for (const providerId of ["crusoe", "fireworks"] as const) {
				activeProvider = providerId;
				const loginResp = await rpc1.request({ type: "login", providerId });
				expect(loginResp).toMatchObject({ command: "login", success: true, data: { providerId } });
			}

			const joinedStdout = rpc1.observedFrames.join("\n");
			expect(joinedStdout).not.toContain(crusoeKey);
			expect(joinedStdout).not.toContain(fireworksKey);
		} finally {
			const { stderr } = await rpc1.close();
			expect(stderr).not.toContain(crusoeKey);
			expect(stderr).not.toContain(fireworksKey);
		}

		// Fresh RPC process sharing the same PI_CODING_AGENT_DIR verifies persistence + independent logout.
		const child2 = await spawnLoginRpc(temp, runtimeSource("accept"));
		const rpc2 = createClient(child2, () => undefined);
		try {
			const crusoeAccounts = await rpc2.request({ type: "get_logout_accounts", providerId: "crusoe" });
			const fwAccounts = await rpc2.request({ type: "get_logout_accounts", providerId: "fireworks" });
			const crusoeRows = ((crusoeAccounts.data as Frame).accounts as Frame[]) ?? [];
			const fwRows = ((fwAccounts.data as Frame).accounts as Frame[]) ?? [];
			expect(crusoeRows).toHaveLength(1);
			expect(crusoeRows[0]).toMatchObject({ provider: "crusoe", active: true });
			expect(fwRows).toHaveLength(1);
			expect(fwRows[0]).toMatchObject({ provider: "fireworks", active: true });

			const logoutCrusoe = await rpc2.request({
				type: "logout",
				providerId: "crusoe",
				credentialId: crusoeRows[0]!.credentialId,
			});
			expect(logoutCrusoe.success).toBe(true);
			expect(
				(((await rpc2.request({ type: "get_logout_accounts", providerId: "crusoe" })).data as Frame)
					.accounts as Frame[]) ?? [],
			).toHaveLength(0);
			expect(
				(((await rpc2.request({ type: "get_logout_accounts", providerId: "fireworks" })).data as Frame)
					.accounts as Frame[]) ?? [],
			).toHaveLength(1);

			const logoutFw = await rpc2.request({
				type: "logout",
				providerId: "fireworks",
				credentialId: fwRows[0]!.credentialId,
			});
			expect(logoutFw.success).toBe(true);
			expect(
				(((await rpc2.request({ type: "get_logout_accounts", providerId: "fireworks" })).data as Frame)
					.accounts as Frame[]) ?? [],
			).toHaveLength(0);
		} finally {
			const { stderr } = await rpc2.close();
			expect(stderr).not.toContain(crusoeKey);
			expect(stderr).not.toContain(fireworksKey);
		}
	}, 45_000);

	it("never echoes a rejected API key in RPC login errors or stderr", async () => {
		await using temp = await TempDir.create("rpc-direct-deepseek-redact-");
		const secret = "crusoe_ECHOED_401_SECRET";
		const child = await spawnLoginRpc(temp, runtimeSource("echo-401"));
		const rpc = createClient(child, frame => {
			if (frame.method === "input") return { value: secret };
			return undefined;
		});
		try {
			const loginResp = await rpc.request({ type: "login", providerId: "crusoe" });
			expect(loginResp.success).toBe(false);
			expect(String(loginResp.error)).toContain("[redacted]");
			expect(String(loginResp.error)).not.toContain(secret);
			expect(rpc.observedFrames.join("\n")).not.toContain(secret);
		} finally {
			const { stderr } = await rpc.close();
			expect(stderr).not.toContain(secret);
		}
	}, 30_000);
});
