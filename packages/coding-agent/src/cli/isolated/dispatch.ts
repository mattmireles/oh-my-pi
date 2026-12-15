import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { oauthRefreshSkewMs } from "@oh-my-pi/pi-ai/auth/refresh";
import {
	AUTH_SCHEMA_VERSION,
	resolveCredentialIdentityKey,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { AuthStorage, type OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { decodeJwtPayload } from "@oh-my-pi/pi-ai/registry/engine/common";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { authPolicyFor, providerDisabledReason } from "@oh-my-pi/pi-catalog/compat/auth";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { modelKind, type Model } from "@oh-my-pi/pi-catalog/types";
import { isAnthropicOAuthToken } from "@oh-my-pi/pi-catalog/utils";
import { CONFIG_DIR_NAME, getAgentDbPath } from "@oh-my-pi/pi-utils/dirs";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import { loginAccount } from "./account";
import { librarianTools } from "./tools";

// A readonly SQLite connection can still initialize or modify WAL sidecars. Require the
// host's Seatbelt fence independently of SQLite flags, including paths not yet present.
function requireWriteFence(files: string[]): void {
	const { i32, ptr: pointer } = FFIType;
	const library = dlopen("/usr/lib/libsandbox.1.dylib", {
		// sandbox_check(pid, operation, SANDBOX_FILTER_PATH, path) is variadic. Darwin arm64
		// passes the first variadic argument on the stack, x86_64 in the fourth register.
		sandbox_check: { args: [i32, pointer, i32, pointer, i32, i32, i32, i32, pointer], returns: i32 },
	});
	try {
		for (const operation of ["file-write-data", "file-write-create", "file-write-unlink"]) {
			const op = Buffer.from(`${operation}\0`);
			for (const file of files) {
				const name = Buffer.from(`${file}\0`);
				if (library.symbols.sandbox_check(process.pid, ptr(op), 1, ptr(name), 0, 0, 0, 0, ptr(name)) !== 1) {
					throw new Error("profile not fenced");
				}
			}
		}
	} finally {
		library.close();
	}
}

function requireNoAcl(files: string[]) {
	const { i32, ptr: pointer } = FFIType;
	const libc = dlopen("libSystem.B.dylib", {
		acl_get_file: { args: [pointer, i32], returns: pointer },
		acl_free: { args: [pointer], returns: i32 },
		__error: { args: [], returns: pointer },
	});
	try {
		const errno = libc.symbols.__error()!;
		for (const file of files) {
			const acl = libc.symbols.acl_get_file(ptr(Buffer.from(`${file}\0`)), 0x100); // ACL_TYPE_EXTENDED
			if (acl) {
				libc.symbols.acl_free(acl);
				throw new Error("extended access");
			}
			requireGrant(read.i32(errno) === os.constants.errno.ENOENT);
		}
	} finally {
		libc.close();
	}
}

function subscriptionFile(): string {
	const account = loginAccount();
	if (!account) throw new Error("unknown account");
	const { uid, homedir } = account;
	const root = path.join(homedir, CONFIG_DIR_NAME);
	const agent = path.join(root, "agent");
	const file = getAgentDbPath(agent);
	if (file !== path.join(agent, "agent.db") || fs.realpathSync(file) !== file) throw new Error("redirected store");
	const files = [file, `${file}-wal`, `${file}-shm`, `${file}-journal`];
	requireWriteFence(files);
	const protectedPaths = [root, agent];
	for (const dir of [root, agent]) {
		const stat = fs.lstatSync(dir);
		if (stat.uid !== uid || !stat.isDirectory() || stat.mode & 0o022) throw new Error("unsafe directory");
	}
	for (const name of files) {
		const stat = fs.lstatSync(name, { throwIfNoEntry: false });
		if (!stat && name !== file) continue;
		protectedPaths.push(name);
		if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.mode & 0o077 || name.endsWith("-journal")) {
			throw new Error("unsafe store");
		}
	}
	requireNoAcl(protectedPaths);
	return file;
}

// The host protocol's closed set, not a route selector. Model definitions and provider
// availability remain the engine's. Neither operation takes a provider or model argument.
const providers = ["anthropic", "openai-codex", "cursor"] as const;
const route = { provider: providers[0], id: "claude-opus-5-5", origin: "https://api.anthropic.com" };
type Subscription = (typeof providers)[number];
type Grant = { id: number; identity: string; access: string; accountId?: string; orgId?: string };

function requireGrant(condition: unknown): asserts condition {
	if (!condition) throw new Error("unverified subscription");
}

function grant(provider: Subscription, id: number, identity: string, data: string, now: number): Grant {
	const row: OAuthCredential = JSON.parse(data);
	const { access, expires, refreshExpires, orgId, accountId } = row;
	requireGrant(!Object.hasOwn(row, "type") && typeof access === "string" && /^\S+$/.test(access));
	requireGrant(typeof row.refresh === "string" && row.refresh !== "__remote__");
	requireGrant(Number.isSafeInteger(expires) && expires > now + oauthRefreshSkewMs(provider));
	requireGrant(refreshExpires === undefined || (Number.isSafeInteger(refreshExpires) && refreshExpires > now));
	requireGrant(!row.apiEndpoint && !row.enterpriseUrl && !row.region && !row.inferenceRegion);
	requireGrant(identity && identity === resolveCredentialIdentityKey(provider, { ...row, type: "oauth" }));
	if (authPolicyFor(provider)?.orgScopedIdentity) {
		requireGrant(typeof orgId === "string" && orgId.trim() && typeof accountId === "string" && accountId.trim());
	}
	if (provider === route.provider) {
		requireGrant(isAnthropicOAuthToken(access) && access.startsWith("sk-ant-oat"));
		requireGrant(typeof row.scope === "string" && row.scope.split(/\s+/).includes("user:inference"));
	} else {
		const claims = decodeJwtPayload(access);
		requireGrant(claims && typeof claims.exp === "number" && claims.exp * 1000 > now + oauthRefreshSkewMs(provider));
		if (provider === "cursor") requireGrant(typeof claims.sub === "string" && claims.sub.trim());
		else {
			const auth = claims["https://api.openai.com/auth"];
			requireGrant(
				auth &&
					typeof auth === "object" &&
					"chatgpt_account_id" in auth &&
					auth.chatgpt_account_id === accountId &&
					orgId === accountId,
			);
		}
	}
	return { id, identity, access, accountId, orgId };
}

type ProbeStage = (stage: "profile_boundary" | "database" | "eligibility" | "projection") => void;

function snapshot(requested: readonly Subscription[], enter?: ProbeStage) {
	enter?.("profile_boundary");
	const file = subscriptionFile();
	enter?.("database");
	// Never use immutable=1 (ignores committed WAL frames) or openSqliteReader (may retry RW).
	using db = new Database(file, { readonly: true, strict: true });
	db.run("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN");
	requireGrant(
		db.query<{ version: number }, []>("SELECT version FROM auth_schema_version WHERE id=1").get()?.version ===
			AUTH_SCHEMA_VERSION,
	);
	const rows = db.query<
		{
			id: number;
			identity_key: string;
			data: string;
			blocked: number;
		},
		[number, number, string]
	>(`SELECT id, identity_key,
		CASE WHEN credential_type='oauth' AND salt IS NULL THEN data END AS data,
		EXISTS(SELECT 1 FROM auth_credential_blocks WHERE credential_id=c.id AND blocked_until_ms>?)
		OR EXISTS(SELECT 1 FROM auth_credential_refresh_leases WHERE credential_id=c.id AND expires_at_ms>?) AS blocked
		FROM auth_credentials c WHERE provider=? AND disabled_cause IS NULL ORDER BY id LIMIT 129`);
	const result = new Map<Subscription, Grant[]>();
	const now = Date.now();
	let unverified = false;
	for (const provider of requested) {
		if (providerDisabledReason(provider, now) !== undefined) continue;
		// SQL, schema and fence failures invalidate the snapshot. A bad login invalidates
		// its entire provider, not independent subscriptions in the same database.
		const active = rows.all(now, now, provider);
		if (!active.length) continue;
		requireGrant(active.length <= 128);
		try {
			result.set(
				provider,
				active.map(row => {
					requireGrant(row.data && !row.blocked);
					return grant(provider, row.id, row.identity_key, row.data, now);
				}),
			);
		} catch {
			unverified = true;
		}
	}
	if (unverified && !result.size) {
		enter?.("eligibility");
		throw new Error("unverified subscription");
	}
	return result;
}

function registryModels(providers: Iterable<Subscription>) {
	// The registry only supplies the normal offline model projection. Never seed its
	// general-purpose resolver with the login or let it consume personal overrides.
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	try {
		const registry = new ModelRegistry(auth, undefined, {
			ignoreLocalModelConfig: true,
			settings: Settings.isolated(),
			cacheDbPath: ":memory:",
		});
		const models: Model[] = [];
		for (const provider of providers) {
			for (const model of registry.getProviderModels(provider)) {
				if (
					model.provider === provider &&
					modelKind(model) === "chat" &&
					registry.find(provider, model.id)?.id === model.id
				)
					models.push(model);
			}
		}
		return models;
	} finally {
		auth.close();
	}
}

export function probeSubscriptions(enter?: ProbeStage) {
	const grants = snapshot(providers, enter);
	enter?.("projection");
	const accounts = [];
	for (const [provider, active] of grants) {
		for (let i = 0; i < active.length; i++) {
			accounts.push({
				provider,
				credentialId: accounts.length + 1,
				type: "oauth",
				label: "Subscription",
				detail: "",
				active: true,
			});
		}
	}
	const models = registryModels(grants.keys()).map(({ provider, id, name, identity, input, contextWindow }) => ({
		provider,
		id,
		name,
		identity: { class: identity.class, family: identity.family, revision: identity.revision },
		input,
		contextWindow,
	}));
	return { accounts, models };
}

function librarianGrant(): Grant {
	const grants = snapshot([route.provider]).get(route.provider);
	requireGrant(grants?.length === 1);
	return grants[0];
}

export function createLibrarianDispatch() {
	const model = registryModels([route.provider]).find(candidate => candidate.id === route.id);
	requireGrant(model?.api === "anthropic-messages" && model.baseUrl === route.origin && !model.headers);
	requireGrant(!model.requestModelId || model.requestModelId === route.id);
	requireGrant(model.thinking?.efforts.includes(Effort.Medium));
	const initial = librarianGrant();
	return (context: Context, signal: AbortSignal) => {
		requireGrant(context.tools === librarianTools && !context.inactiveTools);
		const controller = new AbortController();
		let sent = false;
		let started = false;
		let ended = false;
		let reason: string | undefined;
		let invalid = false;
		const stream = streamAnthropic(model as Model<"anthropic-messages">, context, {
			apiKey: initial.access,
			oauthIdentity: { accountId: initial.accountId, orgId: initial.orgId },
			isOAuth: true,
			thinkingEnabled: true,
			effort: Effort.Medium,
			pinReasoningEffort: true,
			signal: AbortSignal.any([signal, controller.signal]),
			onSseEvent({ event, data, comment }) {
				if (comment !== undefined || event === "ping") return;
				try {
					const frame = JSON.parse(data);
					requireGrant(!ended && frame.type === event);
					if (event === "message_start") {
						requireGrant(!started && frame.message?.model === route.id && frame.message.role === "assistant");
						started = true;
					} else {
						requireGrant(started);
						if (event === "message_delta" && frame.delta?.stop_reason != null) {
							requireGrant(!reason && ["end_turn", "tool_use"].includes(frame.delta.stop_reason));
							reason = frame.delta.stop_reason;
						}
						if (event === "message_stop") ended = true;
					}
				} catch {
					invalid = true;
				}
			},
			async fetch(url, init) {
				// Verify the final wire request, not just the selected model. No redirects,
				// replays, alternate hosts, keys or fallback chain after a refusal.
				try {
					requireGrant(!sent && !signal.aborted && url === `${route.origin}/v1/messages?beta=true`);
					requireGrant(init?.method === "POST");
					const body = JSON.parse(requestBodyText(init) ?? "");
					requireGrant(
						body.model === route.id &&
							body.output_config?.effort === Effort.Medium &&
							body.thinking?.type === "adaptive",
					);
					requireGrant(!("fallbacks" in body) && !("fallback_credit_token" in body) && !("speed" in body));
					const headers = new Headers(init.headers);
					requireGrant(!headers.has("x-api-key") && headers.get("authorization") === `Bearer ${initial.access}`);
					requireGrant(Bun.deepEquals(initial, librarianGrant()));
					sent = true;
					const response = await fetch(url, { ...init, redirect: "error" });
					requireGrant(response.ok);
					return response;
				} catch {
					controller.abort();
					throw new Error("subscription request refused");
				}
			},
		});
		return {
			stream,
			verify(message: AssistantMessage) {
				requireGrant(sent && !invalid && started && ended && !controller.signal.aborted);
				requireGrant(reason === (message.stopReason === "toolUse" ? "tool_use" : "end_turn"));
			},
		};
	};
}
