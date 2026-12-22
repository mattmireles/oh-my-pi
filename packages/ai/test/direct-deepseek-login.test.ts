import { expect, it } from "bun:test";
import { getEnvApiKey } from "../src/env-api-key";
import { loginAttempt } from "./helpers/uai9";

it("validates a Crusoe API key against the authenticated /v1/models endpoint", async () => {
	const { login, requests } = loginAttempt("crusoe", "crusoe_TESTKEY", () => Response.json({ data: [] }));
	expect(await login()).toBe("crusoe_TESTKEY");
	expect(requests).toHaveLength(1);
	expect(requests[0].url).toBe("https://api.inference.crusoecloud.com/v1/models");
	expect(requests[0].headers.get("authorization")).toBe("Bearer crusoe_TESTKEY");
});

it("rejects Crusoe authentication failures and scrubs echoed API keys", async () => {
	const secret = "crusoe_SECRET_KEY_12345";
	const { login } = loginAttempt(
		"crusoe",
		secret,
		() => new Response(JSON.stringify({ errors: [`Authentication failed for ${secret}`] }), { status: 401 }),
	);
	try {
		await login();
		throw new Error("expected rejection");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		expect(message).toContain("Crusoe API key validation failed (401)");
		expect(message).toContain("[redacted]");
		expect(message).not.toContain(secret);
	}
});

it("scrubs echoed API keys from Fireworks validation errors", async () => {
	const secret = "fw_SECRET_KEY_98765";
	const { login } = loginAttempt("fireworks", secret, () => new Response(`invalid key: ${secret}`, { status: 403 }));
	try {
		await login();
		throw new Error("expected rejection");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		expect(message).toContain("Fireworks API key validation failed (403)");
		expect(message).toContain("[redacted]");
		expect(message).not.toContain(secret);
	}
});

it("ignores ambient CRUSOE_API_KEY and FIREWORKS_API_KEY when OMP_NO_AMBIENT_KEYS=1", () => {
	const prevLock = Bun.env.OMP_NO_AMBIENT_KEYS;
	const prevCrusoe = Bun.env.CRUSOE_API_KEY;
	const prevFireworks = Bun.env.FIREWORKS_API_KEY;
	try {
		Bun.env.OMP_NO_AMBIENT_KEYS = "1";
		Bun.env.CRUSOE_API_KEY = "crusoe_AMBIENT";
		Bun.env.FIREWORKS_API_KEY = "fw_AMBIENT";
		expect(getEnvApiKey("crusoe")).toBeUndefined();
		expect(getEnvApiKey("fireworks")).toBeUndefined();
	} finally {
		if (prevLock === undefined) delete Bun.env.OMP_NO_AMBIENT_KEYS;
		else Bun.env.OMP_NO_AMBIENT_KEYS = prevLock;
		if (prevCrusoe === undefined) delete Bun.env.CRUSOE_API_KEY;
		else Bun.env.CRUSOE_API_KEY = prevCrusoe;
		if (prevFireworks === undefined) delete Bun.env.FIREWORKS_API_KEY;
		else Bun.env.FIREWORKS_API_KEY = prevFireworks;
	}
});
