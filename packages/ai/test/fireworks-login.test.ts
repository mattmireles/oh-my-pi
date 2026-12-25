import { expect, it } from "bun:test";
import { loginAttempt, loginWith } from "./helpers/uai9";

it("uses the control-plane list to validate a key without serverless deployments (#3219)", async () => {
	const { login, requests } = loginAttempt("fireworks", "fw_TESTKEY", () => Response.json({ models: [] }));
	expect(await login()).toBe("fw_TESTKEY");
	expect(requests).toHaveLength(1);
	const url = new URL(requests[0].url);
	expect(url.origin + url.pathname).toBe("https://api.fireworks.ai/v1/accounts/fireworks/models");
	expect(url.searchParams.get("filter")).toBe("supports_serverless=true");
	expect(requests[0].headers.get("authorization")).toBe("Bearer fw_TESTKEY");
});

it("reports a rejected key by status only: the vendor's text can repeat it", async () => {
	const { login } = loginAttempt(
		"fireworks",
		"fw_TESTKEY",
		() => new Response("invalid api key fw_TESTKEY", { status: 401 }),
	);
	const failure: unknown = await login().catch(error => error);
	expect(failure).toBeInstanceOf(Error);
	expect(String(failure)).toContain("Fireworks API key validation failed (401)");
	expect(String(failure)).not.toContain("fw_TESTKEY");
	expect(String(failure)).not.toContain("invalid api key");
});

it("keeps the key off a proxy only for a host that locks ambient keys out", async () => {
	const saved = process.env.OMP_NO_AMBIENT_KEYS;
	const proxies: unknown[] = [];
	try {
		for (const lock of ["1", "0"]) {
			process.env.OMP_NO_AMBIENT_KEYS = lock;
			await loginWith("fireworks", {
				onAuth: () => {},
				onPrompt: async () => "fw_TESTKEY",
				fetch: async (_input, init) => {
					proxies.push((init as { proxy?: unknown } | undefined)?.proxy);
					return Response.json({ models: [] });
				},
			});
		}
	} finally {
		if (saved === undefined) delete process.env.OMP_NO_AMBIENT_KEYS;
		else process.env.OMP_NO_AMBIENT_KEYS = saved;
	}
	expect(proxies).toEqual([false, undefined]);
});

it("does not carry the key to wherever a redirect points", async () => {
	const urls: string[] = [];
	const failure: unknown = await loginWith("fireworks", {
		onAuth: () => {},
		onPrompt: async () => "fw_TESTKEY",
		fetch: async (input, init) => {
			urls.push(String(input));
			// As a runtime does it: only `redirect: "manual"` hands the 302 back.
			if (init?.redirect !== "manual") return Response.json({ models: [] });
			return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
		},
	}).catch(error => error);
	expect(failure).toBeInstanceOf(Error);
	expect(urls).toHaveLength(1);
});
