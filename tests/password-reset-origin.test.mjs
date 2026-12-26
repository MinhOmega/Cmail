import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("password-reset", `
	export { trustedResetOrigin } from "./src/lib/auth/password-reset-utils.ts";
	export { completePasswordReset } from "./src/lib/auth/password-reset.ts";
	export { createSession, getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
	export { createLoginChallenge, getLoginChallengeUserId } from "./src/lib/auth/login-challenge.ts";
`);
const { trustedResetOrigin } = app;

test("APP_URL decides the reset link origin whatever the request says", () => {
	assert.equal(trustedResetOrigin({ APP_URL: "https://mail.example.com/" }, "https://evil.example/api"), "https://mail.example.com");
	assert.equal(trustedResetOrigin({ APP_URL: "https://mail.example.com", CMAIL_RUNTIME: "node" }, "http://evil.example/api"), "https://mail.example.com");
});

test("the self-hosted server without APP_URL has no trusted origin", () => {
	assert.equal(trustedResetOrigin({ CMAIL_RUNTIME: "node" }, "http://evil.example/api"), null);
	assert.equal(trustedResetOrigin({ APP_URL: "  ", CMAIL_RUNTIME: "node" }, "http://evil.example/api"), null);
});

test("a malformed or non-HTTP APP_URL sends nothing", () => {
	assert.equal(trustedResetOrigin({ APP_URL: "ftp://mail.example.com" }, "https://mail.example.com/api"), null);
	assert.equal(trustedResetOrigin({ APP_URL: "not a url" }, "https://mail.example.com/api"), null);
});

test("Workers without APP_URL use the request origin", () => {
	assert.equal(trustedResetOrigin({}, "https://mail.example.com/api/auth/password-reset/request"), "https://mail.example.com");
});

async function resetFixture(t) {
	const fixture = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at)
		VALUES ('user', 'user@example.com', 'hash', 'User', 'user', 1);
	`);
	for (const token of ["first", "second"]) {
		fixture.sqlite.prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?, 'user', ?, ?, 1)")
			.run(token, await app.hashSessionToken(token), Date.now() + 300_000);
	}
	const reset = (token) => app.completePasswordReset(fixture.env, token, "new password", new Request("https://mail.example.com"));
	return { ...fixture, reset };
}

test("only one request can redeem a link, and a reset cancels pending logins, sessions and other links", async (t) => {
	const { env, reset } = await resetFixture(t);
	const session = await app.createSession(env, "user");
	const pending = await app.createLoginChallenge(env, "user");
	const results = await Promise.all([reset("first"), reset("first")]);
	assert.equal(results.filter((result) => result.ok).length, 1);
	assert.equal((await reset("second")).ok, false);
	assert.equal(await app.getUserFromSession(env, session), null);
	assert.equal(await app.getLoginChallengeUserId(env, pending), null);
});

test("disabled and deleted accounts cannot redeem links", async (t) => {
	const { sqlite, reset } = await resetFixture(t);
	sqlite.exec("UPDATE users SET disabled = 1");
	assert.equal((await reset("first")).ok, false);
	sqlite.exec("UPDATE users SET disabled = 0, deleted_at = 1");
	assert.equal((await reset("second")).ok, false);
	assert.equal(sqlite.prepare("SELECT password_hash FROM users").get().password_hash, "hash");
});
