import { Database } from "bun:sqlite";
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import { connect, type NetConnectOpts } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import * as log from "@oh-my-pi/pi-utils/logger.js";
import * as account from "../src/cli/isolated/account";
import { createLibrarianDispatch, probeSubscriptions } from "../src/cli/isolated/dispatch";
import { runIsolated } from "../src/cli/isolated/entry";
import { librarianTools } from "../src/cli/isolated/tools";
import { ModelRegistry } from "../src/config/model-registry";
import vector from "./fixtures/isolated-librarian.json";

const child = process.env.OMP_TEST_SUBSCRIPTION_FIXTURE;
const provider = "anthropic";
const model = "claude-opus-5-5";
const accountId = "synthetic-account";
const orgId = "synthetic-org";
const access = "sk-ant-oat01-synthetic";
const now = Date.now();
const fresh = { accountId, orgId, access, refresh: "synthetic", scope: "user:inference", expires: now + 3600_000 };
const identity = `account:${accountId}|org:${orgId}`;
const refusals = {
	denied: 1,
	unfenced: 1,
	missing: 1,
	redirect: 1,
	old: 3,
	checkpointed: 3,
	expired: 4,
	sealed: 4,
	unknown: 4,
	endpoint: 4,
	key: 4,
	conflict: 4,
	blocked: 4,
	scope: 4,
	oversize: 5,
};

function response(served = model, reason = "end_turn") {
	const usage = { input_tokens: 1, output_tokens: 1 };
	const events = [
		{
			type: "message_start",
			message: { type: "message", role: "assistant", id: "msg_test", model: served, content: [], usage },
		},
		{
			type: "content_block_start",
			index: 0,
			content_block:
				reason === "tool_use"
					? { type: "tool_use", name: vector.call.toolName, id: vector.call.toolCallId, input: {} }
					: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta:
				reason === "tool_use"
					? { type: "input_json_delta", partial_json: "{}" }
					: { type: "text_delta", text: "fixture" },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

if (child) {
	test("synthetic profile under Seatbelt", async () => {
		const scratch = fs.realpathSync(os.homedir());
		const root = path.dirname(scratch);
		expect(path.basename(root)).toStartWith("omp-subscriptions-");
		let home = path.join(root, "fresh");
		const lookup = vi.spyOn(account, "loginAccount").mockImplementation(() => ({
			uid: process.geteuid!(),
			homedir: home,
		}));
		const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(response());
		try {
			expect(() => fs.writeFileSync(path.join(home, "must-not-write"), "")).toThrow();
			expect(await runIsolated(["capabilities"])).toBe(0);
			expect(await runIsolated(["probe", "--profile", "other"])).toBe(1);
			expect(await runIsolated(["librarian-once", "--trusted-extension", "other"])).toBe(1);
			lookup.mockReturnValueOnce(undefined);
			expect(await runIsolated(["probe"])).toBe(1);
			process.env.HOME = path.join(root, "redirect");
			try {
				expect(await runIsolated(["probe"])).toBe(1);
			} finally {
				process.env.HOME = scratch;
			}
			expect(await runIsolated(["probe"])).toBe(0);
			const probe = probeSubscriptions();
			expect(send).not.toHaveBeenCalled();
			expect(probe.accounts).toEqual([
				{ provider, credentialId: 1, type: "oauth", active: true, label: "Subscription", detail: "" },
			]);
			expect(probe.models.find(m => m.id === model)).toMatchObject({ provider, input: ["text", "image"] });
			for (const field of [access, accountId, orgId, "refresh", "identity_key"])
				expect(JSON.stringify(probe)).not.toContain(field);
			const dispatch = createLibrarianDispatch();
			const context = {
				tools: librarianTools,
				messages: [{ role: "user" as const, content: "synthetic", timestamp: now }],
			};
			const turn = dispatch(context, new AbortController().signal);
			const answer = await turn.stream.result();
			expect(answer.stopReason).toBe("stop");
			turn.verify(answer);
			expect(send).toHaveBeenCalledTimes(1);
			const [url, init] = send.mock.calls[0]!;
			expect(url).toBe("https://api.anthropic.com/v1/messages?beta=true");
			expect(init?.redirect).toBe("error");
			const headers = new Headers(init?.headers);
			expect(headers.has("x-api-key")).toBe(false);
			expect(headers.get("authorization")).toBe(`Bearer ${access}`);
			const body = JSON.parse(requestBodyText(init) ?? "");
			expect(body).toMatchObject({ model, output_config: { effort: "medium" } });
			expect(body.tools).toHaveLength(7);
			expect(body.fallbacks).toBeUndefined();
			for (const invalid of [response("wrong-model"), response(model, "unknown")]) {
				send.mockResolvedValueOnce(invalid);
				const next = dispatch(context, new AbortController().signal);
				const reply = await next.stream.result();
				expect(() => next.verify(reply)).toThrow();
			}
			send.mockClear();
			home = path.join(root, "others");
			const others = probeSubscriptions();
			expect(others.accounts.map(row => row.provider)).toEqual(["openai-codex", "cursor"]);
			expect(others.models.some(row => row.provider === "openai-codex")).toBe(true);
			expect(createLibrarianDispatch).toThrow();
			home = path.join(root, "mixed");
			expect(await runIsolated(["probe"])).toBe(0);
			expect(createLibrarianDispatch).toThrow();
			home = path.join(root, "multiple");
			expect(probeSubscriptions().accounts.map(row => row.credentialId)).toEqual([1, 2]);
			expect(createLibrarianDispatch).toThrow();
			home = path.join(root, "disabled");
			const denied = await dispatch(context, new AbortController().signal).stream.result();
			expect(["aborted", "error"]).toContain(denied.stopReason);
			expect(probeSubscriptions()).toEqual({ accounts: [], models: [] });
			const expectRefusal = async (status: number) => {
				const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
				const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
				try {
					expect(await runIsolated(["probe"])).toBe(status);
					expect(Bun.deepEquals(stdout.mock.calls, [['{"error":"unverified_subscription"}\n']])).toBe(true);
					expect(stderr).not.toHaveBeenCalled();
				} finally {
					stdout.mockRestore();
					stderr.mockRestore();
				}
			};
			const bootstrap = vi.spyOn(log, "setLogForwarder").mockImplementationOnce(() => {
				throw new Error("synthetic bootstrap failure");
			});
			try {
				await expectRefusal(2);
			} finally {
				bootstrap.mockRestore();
			}
			home = path.join(root, "fresh");
			const projection = vi.spyOn(ModelRegistry.prototype, "getProviderModels").mockImplementationOnce(() => {
				throw new Error("synthetic registry failure");
			});
			try {
				await expectRefusal(5);
			} finally {
				projection.mockRestore();
			}
			for (const [name, status] of Object.entries(refusals)) {
				home = path.join(root, name);
				await expectRefusal(status);
				if (name !== "oversize") expect(createLibrarianDispatch, name).toThrow();
			}
			expect(send).not.toHaveBeenCalled();
			home = path.join(root, "fresh");
			send.mockResolvedValueOnce(response(model, "tool_use")).mockResolvedValueOnce(response());
			expect(await runIsolated(["librarian-once"])).toBe(0);
			expect(send).toHaveBeenCalledTimes(2);
			expect(requestBodyText(send.mock.calls[1]![1])).toContain("2000-01-01");
		} finally {
			send.mockRestore();
			lookup.mockRestore();
		}
	});
} else {
	test.skipIf(process.platform !== "darwin")(
		"reads live WAL grants without mutating the profile and rechecks before sending",
		async () => {
			const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-subscriptions-")));
			const scratch = path.join(root, "scratch");
			const writers: SqliteAuthCredentialStore[] = [];
			try {
				fs.mkdirSync(scratch);
				for (const name of [
					"fresh",
					"others",
					"mixed",
					"multiple",
					"disabled",
					...Object.keys(refusals).filter(name => name !== "missing" && name !== "redirect"),
				]) {
					const dir = path.join(root, name, ".omp", "agent");
					fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
					const file = path.join(dir, "agent.db");
					fs.closeSync(fs.openSync(file, "wx", 0o600));
					const db = new Database(file);
					writers.push(new SqliteAuthCredentialStore(db));
					db.run("PRAGMA wal_checkpoint(TRUNCATE)");
					if (name === "others" || name === "mixed" || name === "oversize") {
						for (const id of name === "others" ? ["openai-codex", "cursor"] : ["openai-codex"]) {
							const codex = id === "openai-codex";
							const claims = {
								exp: Math.floor(fresh.expires / 1000),
								sub: "fixture",
								...(codex ? { "https://api.openai.com/auth": { chatgpt_account_id: accountId } } : {}),
							};
							const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
							const row = {
								access: token,
								expires: fresh.expires,
								refresh: "fixture",
								...(codex ? { accountId, orgId: accountId } : {}),
							};
							db.run(
								"INSERT INTO auth_credentials(provider,credential_type,data,identity_key) VALUES (?,'oauth',?,?)",
								[id, JSON.stringify(row), codex ? `account:${accountId}|org:${accountId}` : "account:fixture"],
							);
						}
						if (name === "others") continue;
					}
					const data = {
						...fresh,
						...(name === "expired" || name === "mixed" ? { expires: now - 1 } : {}),
						...(name === "scope" ? { scope: "" } : {}),
						...(name === "endpoint" ? { apiEndpoint: "https://example.invalid" } : {}),
					};
					db.run(
						"INSERT INTO auth_credentials(id, provider, credential_type, data, identity_key, salt, disabled_cause) VALUES (42, ?, 'oauth', ?, ?, ?, ?)",
						[
							provider,
							JSON.stringify(data),
							name === "unknown" ? null : identity,
							name === "sealed" ? "sealed" : null,
							name === "disabled" ? "disabled" : null,
						],
					);
					if (name === "key") db.run("DELETE FROM auth_credentials");
					if (name === "multiple") {
						db.run(
							"INSERT INTO auth_credentials(provider,credential_type,data,identity_key) VALUES (?,'oauth',?,?)",
							[provider, JSON.stringify({ ...fresh, accountId: "second" }), `account:second|org:${orgId}`],
						);
					}
					if (name === "key" || name === "conflict")
						db.run(
							"INSERT INTO auth_credentials(provider,credential_type,data) VALUES ('anthropic','api_key','{}')",
						);
					if (name === "blocked")
						db.run("INSERT INTO auth_credential_blocks VALUES (42,'anthropic:oauth','',?,?)", [
							now + 3600_000,
							now,
						]);
					if (name === "old") db.run("UPDATE auth_schema_version SET version=1");
					if (name === "oversize") {
						// Each provider fits the snapshot limit; the combined projection does not.
						db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<127)
							INSERT INTO auth_credentials(provider,credential_type,data,identity_key)
							SELECT provider,credential_type,data,identity_key FROM auth_credentials,n WHERE id=42`);
					}
					if (name === "checkpointed") {
						db.run("PRAGMA wal_checkpoint(TRUNCATE)");
						writers.pop()!.close();
						for (const suffix of ["-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
					}
				}
				fs.symlinkSync(path.join(root, "fresh"), path.join(root, "redirect"));
				const files = () =>
					fs
						.readdirSync(root, { recursive: true, encoding: "utf8" })
						.filter(file => !file.startsWith("scratch"))
						.map(file => {
							const stat = fs.lstatSync(path.join(root, file));
							return [file, stat.mode, stat.size, stat.mtimeMs];
						});
				const before = files();
				const repo = path.resolve(import.meta.dir, "../../..");
				const policy = `(version 1)(allow default)(deny network*)(deny file-write*)
					(deny file-read* (subpath "/Users") (subpath "/System/Volumes/Data/Users"))
					(allow file-read* (subpath ${JSON.stringify(repo)}) (literal ${JSON.stringify(process.execPath)})
						(subpath ${JSON.stringify(root)}))
					(deny file-read* (subpath ${JSON.stringify(path.join(root, "denied"))}))
					(deny file-read-data (regex #"(^|/)[.]env($|[.])"))
					(allow file-write* (subpath ${JSON.stringify(scratch)}) (subpath ${JSON.stringify(path.join(root, "unfenced"))}))`;
				const proc = Bun.spawn({
					cmd: [
						"/usr/bin/sandbox-exec",
						"-p",
						policy,
						process.execPath,
						"--no-env-file",
						"--no-install",
						"test",
						import.meta.path,
					],
					cwd: scratch,
					env: { HOME: scratch, TMPDIR: scratch, OMP_NO_AMBIENT_KEYS: "1", OMP_TEST_SUBSCRIPTION_FIXTURE: "1" },
					stdio: ["pipe", "pipe", "pipe", "socket-fd"],
					timeout: 12_000,
				});
				const socket = connect({ fd: proc.stdio[3]! } as NetConnectOpts);
				let calls = "";
				socket.on("data", bytes => {
					calls += bytes.toString();
					if (calls.endsWith("\n")) socket.write(`${JSON.stringify(vector.result)}\n`);
				});
				proc.stdin.write("synthetic");
				proc.stdin.end();
				const [out, err, code] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				socket.destroy();
				expect(code, out + err).toBe(0);
				expect(calls).toBe(`${JSON.stringify(vector.call)}\n`);
				const frames = out
					.split("\n")
					.filter(line => line.startsWith("{"))
					.map(line => JSON.parse(line));
				expect(frames[0]).toEqual({
					protocol: "borg.omp.isolated-subscription.v1",
					operations: ["probe", "borg.omp.librarian-once.v1"],
				});
				expect(frames.slice(1, 3)).toEqual([{ error: "invalid_operation" }, { error: "invalid_operation" }]);
				expect(frames.slice(3, 5)).toEqual([{ error: "unsafe_environment" }, { error: "unsafe_environment" }]);
				expect(frames[5].accounts).toEqual([
					{ provider, credentialId: 1, type: "oauth", active: true, label: "Subscription", detail: "" },
				]);
				expect(frames[5].models.find((m: { id: string }) => m.id === model)).toMatchObject({
					provider,
					input: ["text", "image"],
				});
				expect(frames[6].accounts.map((row: { provider: string }) => row.provider)).toEqual(["openai-codex"]);
				expect(new Set(frames[6].models.map((row: { provider: string }) => row.provider))).toEqual(
					new Set(["openai-codex"]),
				);
				expect(frames.slice(7)).toEqual(vector.stdout);
				expect(files()).toEqual(before);
			} finally {
				for (const store of writers) store.close();
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
		15_000,
	);
}
