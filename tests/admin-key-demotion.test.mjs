import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("admin-key-demotion", `
	export { createSession, getUserFromSession } from "./src/lib/auth/session.ts";
	export { resolveAccounts } from "./src/lib/auth/accounts.ts";
	export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
	export { authenticateMcpRequest } from "./src/lib/mcp/auth.ts";
	export { POST as transfer } from "./src/app/api/accounts/[id]/transfer-primary/route.ts";
	export { PATCH as patch } from "./src/app/api/v1/accounts/[id]/utils.ts";
	export { generateApiKey } from "./src/lib/api-keys.ts";
`);

async function seed(t) {
	const fixture = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('old', 'old@example.com', 'x', 'Old', 'admin', 1, 1),
			('new', 'new@example.com', 'x', 'New', 'admin', 0, 1);
	`);
	const keys = {};
	for (const [id, userId, scopes] of [["k-admin", "old", '["domains","accounts"]'], ["k-mixed", "old", '["read","storage"]'], ["k-mail", "old", '["read","send"]'], ["k-other", "new", '["domains"]']]) {
		const key = app.generateApiKey();
		keys[id] = key.fullKey;
		fixture.sqlite.prepare("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, mailbox_scope_enabled, created_at) VALUES (?, 'legacy', ?, ?, ?, ?, ?, 0, 1)").run(id, userId, id, key.prefix, key.hash, scopes);
	}
	return { ...fixture, keys };
}

test("transferring the primary role revokes the old primary's admin keys only", async (t) => {
	const { env, sqlite } = await seed(t);
	const token = await app.createSession(env, "old");
	const response = await app.transfer(new Request("https://mail.example.com/api/accounts/new/transfer-primary", {
		method: "POST", headers: { Authorization: `Bearer ${token}` },
	}), { params: Promise.resolve({ id: "new" }) });
	assert.equal(response.status, 200);
	assert.deepEqual(sqlite.prepare("SELECT id FROM users WHERE is_primary_admin = 1").all().map((row) => row.id), ["new"]);
	assert.deepEqual(sqlite.prepare("SELECT id FROM api_keys ORDER BY id").all().map((row) => row.id), ["k-mail", "k-other"]);
});

test("an administrative key cannot replace its owner's password or edit a deleted account", async (t) => {
	const { keys, sqlite } = await seed(t);
	const update = (id, password) => app.patch(new Request(`https://mail.example.com/api/v1/accounts/${id}`, {
		method: "PATCH",
		headers: { Authorization: `Bearer ${keys["k-admin"]}`, "Content-Type": "application/json" },
		body: JSON.stringify({ name: "Changed", role: "admin", disabled: false, canManageMailboxes: true, password }),
	}), { params: Promise.resolve({ id }) });
	assert.equal((await update("old", "new-password")).status, 403);
	assert.equal(sqlite.prepare("SELECT password_hash FROM users WHERE id = 'old'").get().password_hash, "x");
	sqlite.exec("UPDATE users SET created_by_user_id = 'old', deleted_at = 1 WHERE id = 'new'");
	assert.equal((await update("new")).status, 409);
	assert.equal(sqlite.prepare("SELECT name FROM users WHERE id = 'new'").get().name, "New");
	sqlite.exec("UPDATE users SET deleted_at = NULL WHERE id = 'new'");
	assert.equal((await update("new")).status, 200);
});

test("soft deletion invalidates browser sessions, the account switcher, API and MCP access", async (t) => {
	const { env, sqlite, keys } = await seed(t);
	const token = await app.createSession(env, "old");
	sqlite.exec("UPDATE api_keys SET kind = 'mcp' WHERE id = 'k-admin'");
	const request = new Request("https://mail.example.com/api/mcp", { headers: { Authorization: `Bearer ${keys["k-admin"]}` } });
	assert.ok(await app.authenticateMcpRequest(env, request));
	assert.ok(await app.authenticateApiKeyValue(env, keys["k-mail"]));
	assert.ok(await app.getUserFromSession(env, token));
	assert.equal((await app.resolveAccounts(env, [token])).length, 1);
	sqlite.exec("UPDATE users SET deleted_at = 1 WHERE id = 'old'");
	assert.equal(await app.getUserFromSession(env, token), null);
	assert.deepEqual(await app.resolveAccounts(env, [token]), []);
	assert.equal(await app.authenticateApiKeyValue(env, keys["k-mail"]), null);
	assert.equal(await app.authenticateMcpRequest(env, request), null);
});
