import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("second-factor-attempts", `
	export { createLoginChallenge } from "./src/lib/auth/login-challenge.ts";
	export { generateTotpSecret, hotp, totpCounter } from "./src/lib/auth/totp.ts";
	export { issueRecoveryCodes } from "./src/lib/auth/recovery-codes.ts";
	export * as mfaVerify from "./src/app/api/auth/mfa/verify/route.ts";
	export * as device from "./src/app/api/auth/device/route.ts";
`, {
	mocks: { "next/headers": "export async function cookies() { return { get: () => undefined }; }" },
});
const { createLoginChallenge, generateTotpSecret, hotp, totpCounter, mfaVerify, device } = app;

// No LOGIN_RATE_LIMIT binding, so these tests depend only on the per-account limit.
async function fixture(t) {
	const { env, sqlite } = await newDatabase(t);
	env.APP_URL = "https://mail.test";
	const secret = generateTotpSecret();
	sqlite.prepare(`INSERT INTO users
		(id, email, password_hash, name, role, is_primary_admin, can_manage_users, can_manage_mailboxes, totp_secret, totp_enabled, created_at)
		VALUES ('alice', 'alice@one.test', 'hash', 'Alice', 'user', 0, 0, 0, ?, 1, 1)`).run(secret);
	const counter = totpCounter();
	const valid = new Set(await Promise.all([counter - 1, counter, counter + 1].map((step) => hotp(secret, step))));
	const goodCode = await hotp(secret, counter);
	const wrongCode = ["000000", "111111", "222222", "333333"].find((code) => !valid.has(code));
	const post = (path, body) => new Request(`https://mail.test${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: "https://mail.test" },
		body: JSON.stringify(body),
	});
	return {
		goodCode,
		wrongCode,
		challenge: () => createLoginChallenge(env, "alice"),
		recoveryCodes: () => app.issueRecoveryCodes(env, "alice"),
		verify: (challengeToken, code) => mfaVerify.POST(post("/api/auth/mfa/verify", { challengeToken, code })),
		deviceVerify: (challengeToken, code) => device.POST(post("/api/auth/device", { challengeToken, code, deviceName: "Phone" })),
	};
}

test("a correct code still signs in after a few wrong ones", async t => {
	const f = await fixture(t);
	const challenge = await f.challenge();
	for (let index = 0; index < 4; index++) assert.equal((await f.verify(challenge, f.wrongCode)).status, 401);
	assert.equal((await f.verify(challenge, f.goodCode)).status, 200);
});

test("wrong codes are limited per account, across challenges and both sign-in routes", async t => {
	const f = await fixture(t);
	for (let index = 0; index < 3; index++) assert.equal((await f.verify(await f.challenge(), f.wrongCode)).status, 401);
	for (let index = 0; index < 2; index++) assert.equal((await f.deviceVerify(await f.challenge(), f.wrongCode)).status, 401);
	assert.equal((await f.verify(await f.challenge(), f.goodCode)).status, 429);
	assert.equal((await f.deviceVerify(await f.challenge(), f.goodCode)).status, 429);
});

test("parallel guesses cannot outrun the per-account limit", async t => {
	const f = await fixture(t);
	const challenge = await f.challenge();
	const statuses = await Promise.all(Array.from({ length: 12 }, () => f.verify(challenge, f.wrongCode).then((response) => response.status)));
	const checked = statuses.filter((status) => status === 401).length;
	assert.ok(checked >= 1 && checked <= 5, `${checked} codes were checked`);
	assert.equal(checked + statuses.filter((status) => status === 429).length, 12);
});

test("a challenge can create one browser session or one mobile key, never both", async t => {
	const f = await fixture(t);
	const challenge = await f.challenge();
	const responses = await Promise.all([f.verify(challenge, f.goodCode), f.deviceVerify(challenge, f.goodCode)]);
	assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 401]);
});

test("a recovery code can only be redeemed once across separate challenges", async t => {
	const f = await fixture(t);
	const [code] = await f.recoveryCodes();
	const [first, second] = await Promise.all([f.challenge(), f.challenge()]);
	const responses = await Promise.all([f.verify(first, code), f.verify(second, code)]);
	assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 401]);
});
