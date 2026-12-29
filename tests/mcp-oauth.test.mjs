import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { applyConfigHeadersToResponse } from "../node_modules/vinext/dist/server/config-headers.js";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("mcp-oauth", `
	export { GET as connections, DELETE as disconnect } from "./src/app/api/mcp/connections/route.ts";
	export { POST as mcp } from "./src/app/mcp/route.ts";
	export { authenticateMcpRequest } from "./src/lib/mcp/auth.ts";
	export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
	export { POST as register } from "./src/app/oauth/register/route.ts";
	export { POST as token, OPTIONS as tokenOptions } from "./src/app/oauth/token/route.ts";
	export { POST as revoke } from "./src/app/oauth/revoke/route.ts";
	export { POST as decide } from "./src/app/api/oauth/authorize/route.ts";
	export { GET as listGrants, DELETE as deleteGrant } from "./src/app/api/oauth/grants/route.ts";
	export { GET as listKeys } from "./src/app/api/api-keys/route.ts";
	export { GET as listMcpKeys, POST as createMcpKey } from "./src/app/api/agent/mcp-keys/route.ts";
	export { GET as resourceMetadata } from "./src/app/.well-known/oauth-protected-resource/mcp/route.ts";
	export { GET as serverMetadata } from "./src/app/.well-known/oauth-authorization-server/route.ts";
	export { validateAuthorizeRequest } from "./src/lib/oauth/authorize.ts";
	export { oauthReturnPath, loginPathFor } from "./src/lib/oauth/return-path-utils.ts";
	export { publicOrigin, requestFromHeaders } from "./src/lib/oauth/origin-utils.ts";
	export { addressKey } from "./src/lib/oauth/address-utils.ts";
	export { isKnownRedirect } from "./src/lib/oauth/redirect-utils.ts";
	export { pruneOAuth } from "./src/lib/oauth/grants.ts";
	export { toSearchParams } from "./src/app/oauth/authorize/utils.ts";
	export { ConsentClient } from "./src/app/oauth/authorize/consent-client.tsx";
	export { LanguageProvider } from "./src/components/language-provider.tsx";
	export { createSession, deleteUserSessions } from "./src/lib/auth/session.ts";
	export { getHeaderRules } from "./src/lib/security/headers.ts";
	export { createElement } from "react";
	export { renderToStaticMarkup } from "react-dom/server";
`);

const ORIGIN = "https://mail.example.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const ALL_SCOPES = ["mcp:read", "mcp:draft", "mcp:organize", "mcp:request-send", "mcp:send", "mcp:calendar-read", "mcp:calendar-write"];

async function setup(t) {
	const fixture = await newDatabase(t, sharedMailboxSeed("read_only"));
	delete fixture.env.CMAIL_RUNTIME;
	fixture.session = await app.createSession(fixture.env, "delegate");
	return fixture;
}

const post = (path, body, { origin = ORIGIN, headers = {} } = {}) => new Request(`${origin}${path}`, { method: "POST", body, headers });
const form = (values) => new URLSearchParams(values);
const asUser = (session, path, init = {}) => new Request(`${ORIGIN}${path}`, { ...init, headers: { Authorization: `Bearer ${session}` } });

async function register(metadata = {}) {
	const response = await app.register(post("/oauth/register", JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", ...metadata })));
	return { status: response.status, body: await response.json(), response };
}

function authorizeQuery(clientId, changes = {}) {
	const values = { response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "s1", code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, scope: "mcp:read mcp:draft", ...changes };
	return form(Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)));
}

async function decide(session, query, changes = {}) {
	const response = await app.decide(asUser(session, "/api/oauth/authorize", {
		method: "POST",
		body: JSON.stringify({ query: query.toString(), accountId: "delegate", decision: "approve", scopes: ["mcp:read"], mailboxIds: ["mb-delegate"], ...changes }),
	}));
	const body = await response.json();
	return { status: response.status, redirect: body.redirect ? new URL(body.redirect) : null, body };
}

async function approve(t, { client, query, ...changes } = {}) {
	const fixture = await setup(t);
	const { body } = client ?? await register();
	const { redirect } = await decide(fixture.session, authorizeQuery(body.client_id, query), changes);
	return { ...fixture, client: body, clientId: body.client_id, redirect, code: redirect.searchParams.get("code") };
}

async function requestToken(values, options) {
	const response = await app.token(post("/oauth/token", form(values), options));
	return { status: response.status, body: await response.json(), response };
}
const exchange = (grant, changes = {}, options) => requestToken({ grant_type: "authorization_code", client_id: grant.clientId, code: grant.code, redirect_uri: CALLBACK, code_verifier: VERIFIER, ...changes }, options);
const refresh = (grant, token, changes = {}) => requestToken({ grant_type: "refresh_token", client_id: grant.clientId, refresh_token: token, ...changes });
const principal = (env, token, origin = ORIGIN) => app.authenticateMcpRequest(env, new Request(`${origin}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }));
const grantCount = (sqlite) => sqlite.prepare("SELECT count(*) AS n FROM api_keys WHERE kind = 'oauth'").get().n;

test("metadata names this origin, S256 and public clients; only the server lists offline_access", async (t) => {
	await setup(t);
	const resource = await app.resourceMetadata(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
	assert.equal(resource.headers.get("Access-Control-Allow-Origin"), "*");
	assert.equal(resource.headers.get("Access-Control-Allow-Credentials"), null);
	assert.deepEqual(await resource.json(), { resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], scopes_supported: ALL_SCOPES, bearer_methods_supported: ["header"], resource_name: "Cmail" });
	const server = await (await app.serverMetadata(new Request("https://mail.other.example/.well-known/oauth-authorization-server"))).json();
	assert.equal(server.issuer, "https://mail.other.example");
	assert.equal(server.token_endpoint, "https://mail.other.example/oauth/token");
	assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
	assert.ok(server.token_endpoint_auth_methods_supported.includes("none"));
	assert.equal(server.client_id_metadata_document_supported, true);
	assert.equal(server.authorization_response_iss_parameter_supported, true);
	assert.deepEqual(server.scopes_supported, [...ALL_SCOPES, "offline_access"]);
	assert.ok(!server.token_endpoint_auth_methods_supported.includes("private_key_jwt"));
	assert.equal(app.tokenOptions().status, 204);
});

test("APP_URL fixes the origin and refuses other hosts", async (t) => {
	const { env } = await setup(t);
	env.APP_URL = ORIGIN;
	assert.equal((await app.serverMetadata(new Request("https://evil.example/.well-known/oauth-authorization-server"))).status, 403);
	assert.equal((await app.token(post("/oauth/token", form({}), { origin: "https://evil.example" }))).status, 403);
	const proxied = new Request("http://127.0.0.1:3000/x", { headers: { "x-forwarded-host": "mail.example.com" } });
	assert.equal((await (await app.serverMetadata(proxied)).json()).issuer, ORIGIN);
	delete env.APP_URL;
	assert.equal(app.publicOrigin(env, app.requestFromHeaders(env, new Headers({ Host: "mail.example.com" }), "/x")), ORIGIN);
	assert.equal(app.publicOrigin(env, app.requestFromHeaders(env, new Headers({ Host: "localhost:3000" }), "/x")), "http://localhost:3000");
});

test("401 from /mcp points at the metadata and says when a token was bad", async (t) => {
	await setup(t);
	const anonymous = await app.mcp(post("/mcp", "{}"));
	assert.equal(anonymous.status, 401);
	assert.equal(anonymous.headers.get("WWW-Authenticate"), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="${ALL_SCOPES.join(" ")}"`);
	const bad = await app.mcp(post("/mcp", "{}", { headers: { Authorization: "Bearer cmo_at_nope" } }));
	assert.match(bad.headers.get("WWW-Authenticate"), /^Bearer error="invalid_token", resource_metadata=/);
});

test("sign-in, token exchange and an MCP call work end to end", async (t) => {
	const grant = await approve(t);
	assert.equal(grant.redirect.origin + grant.redirect.pathname, CALLBACK);
	assert.equal(grant.redirect.searchParams.get("state"), "s1");
	assert.equal(grant.redirect.searchParams.get("iss"), ORIGIN);
	const { status, body, response } = await exchange(grant);
	assert.equal(status, 200);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	assert.equal(body.token_type, "Bearer");
	assert.equal(body.expires_in, 3600);
	assert.equal(body.scope, "mcp:read");
	const who = await principal(grant.env, body.access_token);
	assert.equal(who.source, "oauth");
	assert.deepEqual(who.scopes, ["mcp:read"]);
	assert.deepEqual(who.mailboxIds, ["mb-delegate"]);
	assert.equal(who.user.id, "delegate");
	const call = await app.mcp(post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }), { headers: { Authorization: `Bearer ${body.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }));
	assert.equal(call.status, 200);
	assert.ok(!(await call.text()).includes("manage_accounts"));
	const stored = JSON.stringify(grant.sqlite.prepare("SELECT * FROM oauth_tokens").all()) + JSON.stringify(grant.sqlite.prepare("SELECT * FROM api_keys").all());
	for (const secret of [grant.code, body.access_token, body.refresh_token]) assert.ok(!stored.includes(secret), "a raw token was stored");
});

test("a wrong verifier or redirect URI is refused without spending the code", async (t) => {
	const grant = await approve(t);
	for (const changes of [{ code_verifier: "w".repeat(50) }, { code_verifier: "" }, { redirect_uri: "https://claude.ai/other" }]) assert.equal((await exchange(grant, changes)).body.error, "invalid_grant");
	assert.equal((await exchange(grant)).status, 200);
});

test("replaying a code revokes what it issued", async (t) => {
	const grant = await approve(t);
	const { body } = await exchange(grant);
	const replay = await exchange(grant);
	assert.equal(replay.status, 400);
	assert.equal(replay.body.error, "invalid_grant");
	assert.equal(await principal(grant.env, body.access_token), null);
	assert.equal((await refresh(grant, body.refresh_token)).body.error, "invalid_grant");
	assert.equal(grantCount(grant.sqlite), 0);
});

test("a code expires, and belongs to its client and origin", async (t) => {
	const grant = await approve(t);
	const other = (await register()).body.client_id;
	assert.equal((await exchange(grant, { resource: "https://evil.example/mcp" })).body.error, "invalid_target");
	assert.equal((await exchange(grant, { client_id: other })).body.error, "invalid_grant");
	assert.equal((await exchange(grant, {}, { origin: "https://mail.other.example" })).body.error, "invalid_grant");
	grant.sqlite.exec("UPDATE oauth_tokens SET expires_at = 1");
	assert.equal((await exchange(grant)).body.error, "invalid_grant");
});

test("refresh rotates, tolerates a parallel retry and revokes on a late replay", async (t) => {
	const grant = await approve(t);
	const first = (await exchange(grant, { resource: `${ORIGIN}/mcp` })).body;
	assert.equal((await refresh(grant, first.refresh_token, { resource: "https://evil.example/mcp" })).body.error, "invalid_target");
	const parallel = await Promise.all([refresh(grant, first.refresh_token), refresh(grant, first.refresh_token)]);
	assert.deepEqual(parallel.map((item) => item.status), [200, 200]);
	assert.notEqual(parallel[0].body.refresh_token, parallel[1].body.refresh_token);
	assert.ok(await principal(grant.env, parallel[1].body.access_token));
	assert.equal((await refresh(grant, parallel[0].body.refresh_token, { scope: "mcp:send" })).body.error, "invalid_scope");
	const wider = await refresh(grant, parallel[1].body.refresh_token, { scope: "mcp:read mcp:send" });
	assert.deepEqual([wider.status, wider.body.scope], [200, "mcp:read"]);
	assert.deepEqual((await principal(grant.env, wider.body.access_token)).scopes, ["mcp:read"]);
	assert.equal((await refresh(grant, parallel[0].body.refresh_token, { scope: "mcp:read offline_access" })).status, 200);
	grant.sqlite.exec("UPDATE oauth_tokens SET used_at = used_at - 120 WHERE used_at IS NOT NULL");
	assert.equal((await refresh(grant, first.refresh_token)).body.error, "invalid_grant");
	assert.equal(await principal(grant.env, parallel[1].body.access_token), null);
	assert.equal(grantCount(grant.sqlite), 0);
});

test("access tokens are bound to their origin and time", async (t) => {
	const grant = await approve(t);
	const { body } = await exchange(grant);
	assert.equal(await principal(grant.env, body.access_token, "https://mail.other.example"), null);
	assert.equal(await principal(grant.env, body.refresh_token), null);
	assert.ok(await principal(grant.env, body.access_token));
	grant.sqlite.exec("UPDATE oauth_tokens SET expires_at = 1 WHERE type = 'access'");
	assert.equal(await principal(grant.env, body.access_token), null);
	assert.equal(await app.authenticateApiKeyValue(grant.env, body.access_token), null);
});

test("a disabled or deleted user loses access and cannot refresh", async (t) => {
	const grant = await approve(t);
	const { body } = await exchange(grant);
	for (const column of ["disabled", "deleted_at"]) {
		grant.sqlite.exec(`UPDATE users SET ${column} = 1 WHERE id = 'delegate'`);
		assert.equal(await principal(grant.env, body.access_token), null);
		assert.equal((await refresh(grant, body.refresh_token)).body.error, "invalid_grant");
		grant.sqlite.exec(`UPDATE users SET ${column} = ${column === "disabled" ? 0 : "NULL"} WHERE id = 'delegate'`);
	}
	assert.ok(await principal(grant.env, body.access_token));
});

test("mailboxes are limited to the chosen ones and follow live access", async (t) => {
	const grant = await approve(t, { mailboxIds: ["mb-team"] });
	const { body } = await exchange(grant);
	assert.deepEqual((await principal(grant.env, body.access_token)).mailboxIds, ["mb-team"]);
	grant.sqlite.exec("DELETE FROM mailbox_access WHERE user_id = 'delegate'");
	assert.deepEqual((await principal(grant.env, body.access_token)).mailboxIds, []);
	const query = authorizeQuery(grant.clientId);
	assert.equal((await decide(grant.session, query, { mailboxIds: ["mb-admin"] })).status, 403);
	assert.equal((await decide(grant.session, query, { mailboxIds: [] })).status, 400);
});

test("the decision cannot exceed the request, and names the account it was shown for", async (t) => {
	const { session } = await setup(t);
	const query = authorizeQuery((await register()).body.client_id);
	assert.equal((await decide(session, query, { scopes: ["mcp:send"] })).status, 400);
	assert.equal((await decide(session, query, { scopes: ["accounts"] })).status, 400);
	assert.equal((await decide(session, query, { accountId: "admin" })).status, 409);
	const denied = await decide(session, query, { decision: "deny" });
	assert.equal(denied.redirect.searchParams.get("error"), "access_denied");
	assert.equal(denied.redirect.searchParams.get("iss"), ORIGIN);
	assert.equal((await app.decide(post("/api/oauth/authorize", "{}", { headers: { Origin: "https://evil.example" } }))).status, 401);
});

test("authorization errors redirect only to a registered address", async (t) => {
	const { db } = await setup(t);
	const clientId = (await register({ redirect_uris: [CALLBACK, "http://127.0.0.1/callback"] })).body.client_id;
	const check = (changes) => app.validateAuthorizeRequest(db, ORIGIN, authorizeQuery(clientId, changes));
	assert.deepEqual(await check({ client_id: "client_missing" }), { kind: "error", reason: "client" });
	for (const redirect_uri of [null, "https://evil.example/cb", `${CALLBACK}/x`, `${CALLBACK}?a=1`, "http://127.0.0.1:3118/other", "http://localhost:3118/callback", "http://127.0.0.1.evil.example/callback"]) {
		assert.deepEqual(await check({ redirect_uri }), { kind: "error", reason: "redirect" }, String(redirect_uri));
	}
	assert.equal((await check({ redirect_uri: "http://127.0.0.1:3118/callback" })).kind, "ok");
	const failures = { scope: ["accounts", "invalid_scope"], response_type: ["token", "unsupported_response_type"], code_challenge_method: ["plain", "invalid_request"], code_challenge: [null, "invalid_request"], resource: ["https://evil.example/mcp", "invalid_target"] };
	for (const [name, [value, error]] of Object.entries(failures)) {
		const result = await check({ [name]: value });
		assert.equal(result.kind, "redirect", name);
		const url = new URL(result.url);
		assert.ok(result.url.startsWith(CALLBACK));
		assert.deepEqual([url.searchParams.get("error"), url.searchParams.get("state"), url.searchParams.get("iss")], [error, "s1", ORIGIN]);
	}
	assert.equal(new URL((await check({ scope: "mcp:read domains" })).url).searchParams.get("error"), "invalid_scope");
	for (const resource of [null, ORIGIN, `${ORIGIN}/`, `${ORIGIN}/mcp/`]) assert.equal((await check({ resource })).request.resource, `${ORIGIN}/mcp`);
	assert.deepEqual((await check({ scope: null })).request.scopes, ALL_SCOPES);
	assert.deepEqual((await check({ scope: "offline_access" })).request.scopes, ALL_SCOPES);
	assert.deepEqual((await check({ scope: "openid offline_access mcp:read" })).request.scopes, ["mcp:read"]);
	const repeated = authorizeQuery(clientId);
	repeated.append("redirect_uri", CALLBACK);
	assert.deepEqual(await app.validateAuthorizeRequest(db, ORIGIN, repeated), { kind: "error", reason: "redirect" });
	assert.equal(app.toSearchParams({ a: ["1", "2"], b: "3", c: undefined }).toString(), "a=1&a=2&b=3");
});

test("registration accepts https and loopback only, and confidential clients need their secret", async (t) => {
	const { session } = await setup(t);
	for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "cursor://cb", "https://a.example/cb#x", "https://u:p@a.example/cb"]) assert.equal((await register({ redirect_uris: [uri] })).body.error, "invalid_redirect_uri", uri);
	assert.equal((await register({ redirect_uris: [] })).body.error, "invalid_redirect_uri");
	assert.equal((await register({ token_endpoint_auth_method: "private_key_jwt" })).body.error, "invalid_client_metadata");
	const registered = await register({ client_name: "A\u202Eb\n", token_endpoint_auth_method: undefined });
	assert.equal(registered.status, 201);
	assert.equal(registered.body.client_name, "Ab");
	assert.equal(registered.body.token_endpoint_auth_method, "client_secret_basic");
	const { client_id: clientId, client_secret: secret } = registered.body;
	const { redirect } = await decide(session, authorizeQuery(clientId));
	const grant = { clientId, code: redirect.searchParams.get("code") };
	const missing = await exchange(grant);
	assert.deepEqual([missing.status, missing.body.error], [401, "invalid_client"]);
	assert.equal((await exchange(grant, { client_secret: "wrong" })).status, 401);
	const basic = { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}` };
	assert.equal((await exchange(grant, {}, { headers: basic })).status, 200);
	assert.equal((await requestToken({ grant_type: "password", client_id: clientId, client_secret: secret })).body.error, "unsupported_grant_type");
});

test("client metadata documents are fetched safely and must name themselves", async (t) => {
	const { db, sqlite } = await setup(t);
	const id = "https://claude.ai/oauth/claude-code-client-metadata";
	const document = { client_id: id, client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], token_endpoint_auth_method: "none" };
	const calls = [];
	const check = (clientId, respond, assertPublicHost = async () => {}) => app.validateAuthorizeRequest(db, ORIGIN, authorizeQuery(clientId, { redirect_uri: "http://localhost:43110/callback" }), {
		assertPublicHost,
		fetch: async (url, init) => { calls.push({ url, init }); return respond(); },
	});
	const ok = await check(id, () => Response.json(document));
	assert.equal(ok.kind, "ok");
	assert.equal(ok.request.client.name, "Claude Code");
	assert.equal(calls[0].init.redirect, "manual");
	assert.ok(calls[0].init.signal instanceof AbortSignal);
	// The stored copy answers for a day, and outlives a refresh that fails.
	assert.equal((await check(id, () => { throw new Error("must not fetch"); })).kind, "ok");
	assert.equal(calls.length, 1);
	const age = () => sqlite.exec("UPDATE oauth_clients SET metadata_fetched_at = metadata_fetched_at - 90000");
	age();
	assert.equal((await check(id, () => new Response("down", { status: 500 }))).kind, "ok");
	assert.equal((await check(id, () => Response.json({ ...document, client_name: "Renamed" }))).request.client.name, "Renamed");
	assert.equal(calls.length, 3);
	// A client without a built-in copy has nothing to fall back on.
	const strangerId = "https://assistant.example/oauth/client-metadata";
	const stranger = { ...document, client_id: strangerId };
	const refused = {
		"another client_id": () => Response.json({ ...stranger, client_id: `${strangerId}2` }),
		redirect: () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } }),
		"too large": () => Response.json({ ...stranger, padding: "x".repeat(33 * 1024) }),
		"not JSON": () => new Response("<html>"),
		"shared secret": () => Response.json({ ...stranger, token_endpoint_auth_method: "client_secret_post" }),
		"network failure": () => { throw new Error("timeout"); },
	};
	for (const [name, respond] of Object.entries(refused)) assert.deepEqual(await check(strangerId, respond), { kind: "error", reason: "client" }, name);
	assert.equal((await check(strangerId, () => Response.json(stranger), async () => { throw new Error("private"); })).kind, "error");
	// ChatGPT's document prefers private_key_jwt; it is still served as a public client.
	const chatgpt = "https://chatgpt.com/oauth/client.json";
	const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
	const result = await app.validateAuthorizeRequest(db, ORIGIN, authorizeQuery(chatgpt, { redirect_uri: callback }), { assertPublicHost: async () => {}, fetch: async () => Response.json({ client_id: chatgpt, client_name: "ChatGPT", redirect_uris: [callback], token_endpoint_auth_method: "private_key_jwt" }) });
	assert.equal(result.request.client.authMethod, "none");
	const before = calls.length;
	for (const bad of ["http://claude.ai/client", "https://localhost/client", "https://10.0.0.1/client", "https://claude.ai/", "https://claude.ai/client#x", "https://claude.ai:8443/client", `https://claude.ai/${"x".repeat(200)}`]) assert.equal((await check(bad, () => Response.json(document))).kind, "error", bad);
	assert.equal(calls.length, before, "a refused URL must not be fetched");
});

test("a metadata-document client can complete the flow over loopback", async (t) => {
	const fixture = await setup(t);
	const id = "https://claude.ai/oauth/claude-code-client-metadata";
	const realFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = realFetch; });
	globalThis.fetch = async (url) => String(url) === id
		? Response.json({ client_id: id, client_name: "Claude Code", redirect_uris: ["http://localhost/callback"] })
		: Response.json({ Status: 0, Answer: [{ name: "claude.ai", type: new URL(String(url)).searchParams.get("type") === "AAAA" ? 28 : 1, TTL: 1, data: new URL(String(url)).searchParams.get("type") === "AAAA" ? "2607:6bc0::10" : "160.79.104.10" }] });
	const redirectUri = "http://localhost:43110/callback";
	const query = authorizeQuery(id, { redirect_uri: redirectUri });
	const code = async () => (await decide(fixture.session, query)).redirect.searchParams.get("code");
	const first = { clientId: id, code: await code() };
	assert.equal((await exchange(first, { redirect_uri: "http://localhost:43111/callback" })).body.error, "invalid_grant");
	assert.equal((await exchange(first, { redirect_uri: redirectUri })).status, 200);
	// A second approval is a separate grant.
	assert.equal((await exchange({ clientId: id, code: await code() }, { redirect_uri: redirectUri })).status, 200);
	assert.equal(grantCount(fixture.sqlite), 2);
});

test("grants are listed under connected apps only, and revoking one ends it", async (t) => {
	const grant = await approve(t);
	const { body } = await exchange(grant);
	const { apps } = await (await app.listGrants(asUser(grant.session, "/api/oauth/grants"))).json();
	assert.deepEqual(apps.map(({ name, scopes, mailboxIds }) => ({ name, scopes, mailboxIds })), [{ name: "Claude", scopes: ["mcp:read"], mailboxIds: ["mb-delegate"] }]);
	assert.deepEqual((await (await app.listKeys(asUser(grant.session, "/api/api-keys"))).json()).apiKeys, []);
	assert.deepEqual((await (await app.listMcpKeys(asUser(grant.session, "/api/agent/mcp-keys"))).json()).keys, []);
	const { prefix } = grant.sqlite.prepare("SELECT prefix FROM api_keys WHERE kind = 'oauth'").get();
	for (const presented of [prefix, prefix.slice(0, 12), "!"]) assert.equal(await app.authenticateApiKeyValue(grant.env, presented), null);
	const remove = (session) => app.deleteGrant(asUser(session, `/api/oauth/grants?id=${apps[0].id}`, { method: "DELETE" }));
	assert.equal((await remove(await app.createSession(grant.env, "author"))).status, 404);
	assert.equal((await remove(grant.session)).status, 200);
	assert.equal(await principal(grant.env, body.access_token), null);
	assert.equal((await refresh(grant, body.refresh_token)).body.error, "invalid_grant");
});

test("the revocation endpoint and a password change end grants", async (t) => {
	const grant = await approve(t);
	const first = (await exchange(grant)).body;
	const revoke = (clientId, token) => app.revoke(post("/oauth/revoke", form({ client_id: clientId, token })));
	const other = (await register()).body.client_id;
	assert.equal((await revoke(other, first.refresh_token)).status, 200);
	assert.ok(await principal(grant.env, first.access_token), "another client cannot revoke it");
	assert.equal((await revoke(grant.clientId, "unknown")).status, 200);
	await revoke(grant.clientId, first.access_token);
	assert.equal(await principal(grant.env, first.access_token), null);
	assert.equal((await refresh(grant, first.refresh_token)).status, 200);
	await revoke(grant.clientId, first.refresh_token);
	assert.equal(grantCount(grant.sqlite), 0);
	await decide(grant.session, authorizeQuery(grant.clientId));
	assert.equal(grantCount(grant.sqlite), 1);
	await app.deleteUserSessions(grant.env, "delegate");
	assert.equal(grantCount(grant.sqlite), 0);
	assert.equal(grant.sqlite.prepare("SELECT count(*) AS n FROM oauth_tokens").get().n, 0);
});

test("maintenance removes dead grants, old tokens and unused registrations", async (t) => {
	const grant = await approve(t);
	await exchange(grant);
	const unused = (await register()).body.client_id;
	await app.pruneOAuth(grant.env);
	assert.equal(grantCount(grant.sqlite), 1);
	assert.equal(grant.sqlite.prepare("SELECT count(*) AS n FROM oauth_clients").get().n, 2);
	await app.pruneOAuth(grant.env, new Date(Date.now() + 6 * 86_400_000));
	assert.ok(grant.sqlite.prepare("SELECT client_id FROM oauth_clients WHERE client_id = ?").get(unused));
	await app.pruneOAuth(grant.env, new Date(Date.now() + 8 * 86_400_000));
	assert.equal(grantCount(grant.sqlite), 1);
	assert.ok(!grant.sqlite.prepare("SELECT client_id FROM oauth_clients WHERE client_id = ?").get(unused));
	assert.deepEqual(grant.sqlite.prepare("SELECT type FROM oauth_tokens").all().map((row) => row.type), ["refresh"]);
	await app.pruneOAuth(grant.env, new Date(Date.now() + 91 * 86_400_000));
	assert.equal(grantCount(grant.sqlite), 0);
	assert.deepEqual(grant.sqlite.prepare("SELECT client_id FROM oauth_clients").all().map((row) => row.client_id), [grant.clientId], "a client that had a grant stays");
	grant.sqlite.exec("DROP TABLE oauth_tokens; DROP TABLE oauth_clients;");
	await app.pruneOAuth(grant.env);
	assert.equal((await register()).status, 503);
});

test("rate limits answer 429 per address", async (t) => {
	const { env } = await setup(t);
	const keys = [];
	const limiter = (name) => ({ limit: async ({ key }) => { keys.push(`${name} ${key}`); return { success: false }; } });
	env.AGENT_RATE_LIMIT = limiter("agent");
	assert.equal((await app.token(post("/oauth/token", form({}), { headers: { "cf-connecting-ip": "203.0.113.9" } }))).status, 429);
	assert.equal((await register()).status, 429);
	env.DEVICE_LOGIN_RATE_LIMIT = limiter("strict");
	assert.equal((await register()).status, 429);
	assert.deepEqual(keys, ["agent oauth-token:203.0.113.9", "agent oauth-register:unknown", "strict oauth-register:unknown"]);
	assert.equal(app.addressKey("::ffff:203.0.113.9"), "203.0.113.9");
	assert.equal(app.addressKey("2001:DB8:0:1:aaaa::1"), "2001:db8:0:1::/64");
	assert.equal(app.addressKey("2001:db8:0:1:2:3:4:5"), app.addressKey("2001:db8::1:ffff:0:0:9"));
	assert.equal(app.addressKey("2001:db8::1"), "2001:db8:0:0::/64");
	assert.equal(app.addressKey("::1"), "0:0:0:0::/64");
});

test("static MCP keys keep working and can hold mcp:send", async (t) => {
	const { env, session } = await setup(t);
	const response = await app.createMcpKey(asUser(session, "/api/agent/mcp-keys", { method: "POST", body: JSON.stringify({ name: "k", mailboxIds: ["mb-delegate"], scopes: ["mcp:read", "mcp:send"] }) }));
	const { key } = await response.json();
	const who = await principal(env, key);
	assert.deepEqual([who.source, who.scopes, who.mailboxIds], ["key", ["mcp:read", "mcp:send"], ["mb-delegate"]]);
	// A static key is not bound to one of the served domains.
	assert.ok(await principal(env, key, "https://mail.other.example"));
});

test("login returns only to the consent page", () => {
	const path = `/oauth/authorize?${authorizeQuery("client_x")}`;
	assert.equal(app.oauthReturnPath(path), path);
	assert.equal(app.oauthReturnPath(new URL(app.loginPathFor(path, { add: true }), ORIGIN).searchParams.get("next")), path);
	for (const bad of [undefined, null, ["/oauth/authorize"], "", "/inbox", "https://evil.example/oauth/authorize", "//evil.example/oauth/authorize", "/\\evil.example/oauth/authorize", "/oauth/authorize/../../inbox", "/oauth/authorizeevil", "/oauth/authorize/x", "/oauth/authorize\\@evil.example", "/oauth/authorize?a=\nb", "javascript:alert(1)", "@evil.example/oauth/authorize"]) {
		assert.equal(app.oauthReturnPath(bad), null, String(bad));
	}
});

test("the consent page escapes the name, warns about unknown sites and preselects nothing for them", () => {
	const render = (props) => app.renderToStaticMarkup(app.createElement(app.LanguageProvider, { initialLocale: "en" }, app.createElement(app.ConsentClient, {
		query: "", clientName: "<img src=x>", resource: `${ORIGIN}/mcp`, redirectHost: "claude.ai", loopback: false, known: true, account: { id: "u", email: "me@example.com" }, switchAccountPath: "/login?add=1", scopes: ALL_SCOPES, mailboxes: [{ id: "m1", address: "me@example.com" }, { id: "m2", address: "team@example.com" }], ...props,
	})));
	const known = render({});
	assert.ok(known.includes("&lt;img src=x&gt;") && !known.includes("<img src=x>"));
	assert.equal(known.match(/checked=""/g).length, ALL_SCOPES.length - 1, "every scope but mcp:send, and no mailbox");
	assert.ok(known.includes("Select all"));
	assert.ok(!known.includes("does not recognize"));
	const unknown = render({ known: false, redirectHost: "evil.example" });
	assert.equal(unknown.match(/checked=""/g), null);
	assert.ok(unknown.includes("does not recognize evil.example"));
	for (const page of [known, unknown]) assert.ok(page.includes(`only if you just added ${ORIGIN}/mcp to that app yourself`));
	assert.equal(render({ scopes: ["mcp:read"] }).match(/type="checkbox"/g).length, 3);
	assert.deepEqual(["https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/ab-C_1", "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback", "http://localhost:1/cb"].map(app.isKnownRedirect), Array(5).fill(true));
	for (const other of ["https://chatgpt.com/aip/g-x/oauth/callback", "https://chatgpt.com/connector/oauth/", "https://chatgpt.com/connector/oauth/a/../../../aip/x", "https://chatgpt.com/connector/oauth/a?next=x", "https://claude.ai/api/mcp/auth_callback?x=1", "https://chatgpt.com.evil.example/connector/oauth/a", "https://chatgpt.com:444/connector/oauth/a"]) assert.equal(app.isKnownRedirect(other), false, other);
});

test("only the consent page and the login in front of it get special headers", () => {
	const headersOf = (path) => {
		const url = new URL(path, ORIGIN);
		const headers = new Headers();
		applyConfigHeadersToResponse(headers, { pathname: url.pathname, configHeaders: app.getHeaderRules(), requestContext: { headers: new Headers(), cookies: {}, query: url.searchParams, host: url.host }, basePathState: { basePath: "", hadBasePath: true }, recordCacheability: false });
		return [headers.get("X-Frame-Options"), /frame-ancestors '(\w+)'/.exec(headers.get("Content-Security-Policy"))[1], headers.get("Cross-Origin-Opener-Policy")];
	};
	assert.deepEqual(headersOf("/oauth/authorize?client_id=a"), ["DENY", "none", "unsafe-none"]);
	assert.deepEqual(headersOf(app.loginPathFor(`/oauth/authorize?${authorizeQuery("client_x")}`)), ["SAMEORIGIN", "self", "unsafe-none"]);
	for (const path of ["/login", "/login?next=/inbox", "/login?next=x/oauth/authorize", "/login?next=/oauth/authorizeevil", "/inbox?next=/oauth/authorize"]) assert.deepEqual(headersOf(path), ["SAMEORIGIN", "self", "same-origin"], path);
});

test("an open redirect through a registered address is refused", async (t) => {
	const { db, session } = await setup(t);
	const callback = "https://evil.example/landing";
	const { client_id: clientId } = (await register({ redirect_uris: [callback, "https://chatgpt.com/aip/g-x/oauth/callback"] })).body;
	for (const redirect_uri of [callback, "https://chatgpt.com/aip/g-x/oauth/callback"]) {
		const query = authorizeQuery(clientId, { redirect_uri, scope: "accounts" });
		assert.deepEqual(await app.validateAuthorizeRequest(db, ORIGIN, query), { kind: "error", reason: "request" });
		assert.equal((await decide(session, query, { decision: "deny" })).redirect, null);
	}
	const denied = await decide(session, authorizeQuery(clientId, { redirect_uri: callback }), { decision: "deny" });
	assert.equal(denied.redirect.origin, "https://evil.example");
});

test("registrations are bounded in size and number", async (t) => {
	const { sqlite, session } = await setup(t);
	const long = (length) => `https://a.example/${"é".repeat(length)}`;
	assert.equal((await register({ redirect_uris: [long(400), long(400)] })).status, 201);
	assert.equal((await register({ redirect_uris: [long(600), long(600)] })).body.error, "invalid_redirect_uri");
	const approved = (await register()).body.client_id;
	await decide(session, authorizeQuery(approved));
	const now = Math.floor(Date.now() / 1000);
	sqlite.exec("DELETE FROM oauth_clients WHERE last_used_at IS NULL");
	const insert = sqlite.prepare("INSERT INTO oauth_clients (client_id, name, redirect_uris, source, created_at) VALUES (?, 'x', '[]', 'dcr', ?)");
	for (let index = 0; index < 2000; index += 1) insert.run(`c${index}`, now - 60);
	const full = await register();
	assert.deepEqual([full.status, full.body.error], [503, "temporarily_unavailable"]);
	sqlite.prepare("UPDATE oauth_clients SET created_at = ? WHERE client_id IN ('c7', 'c8')").run(now - 7200);
	sqlite.prepare("UPDATE oauth_clients SET created_at = ? WHERE client_id = 'c9' OR client_id = ?").run(now - 9000, approved);
	assert.equal((await register()).status, 201);
	const left = (id) => !!sqlite.prepare("SELECT 1 FROM oauth_clients WHERE client_id = ?").get(id);
	assert.deepEqual(["c9", "c8", "c7", approved].map(left), [false, true, true, true]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM oauth_clients WHERE last_used_at IS NULL").get().n, 2000);
});

test("a password change during consent leaves no grant behind", async (t) => {
	const { env, session, sqlite } = await setup(t);
	const query = authorizeQuery((await register()).body.client_id);
	const batch = env.DB.batch.bind(env.DB);
	// The other request has already revoked grants when this one writes its own.
	env.DB.batch = async (statements) => { const result = await batch(statements); sqlite.exec("DELETE FROM sessions WHERE user_id = 'delegate'"); return result; };
	const result = await decide(session, query);
	env.DB.batch = batch;
	assert.deepEqual([result.status, result.redirect], [401, null]);
	assert.equal(grantCount(sqlite), 0);

	const statements = [];
	const prepare = env.DB.prepare.bind(env.DB);
	env.DB.prepare = (sql) => { statements.push(sql); return prepare(sql); };
	const kept = await app.createSession(env, "delegate");
	await app.createSession(env, "delegate");
	await app.deleteUserSessions(env, "delegate", kept);
	env.DB.prepare = prepare;
	const position = (pattern) => statements.findIndex((sql) => pattern.test(sql));
	assert.ok(position(/^delete from "sessions"/) >= 0 && position(/^delete from "sessions"/) < position(/^select "id" from "api_keys"/), "sessions must go before grants are looked up");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = 'delegate'").get().n, 1);
});

test("cleanup spares a grant whose refresh is being written", async (t) => {
	const grant = await approve(t);
	await exchange(grant);
	const now = Math.floor(Date.now() / 1000);
	grant.sqlite.exec(`UPDATE api_keys SET created_at = 1; UPDATE oauth_tokens SET used_at = ${now - 60} WHERE type = 'refresh'`);
	await app.pruneOAuth(grant.env);
	assert.equal(grantCount(grant.sqlite), 1);
	grant.sqlite.exec(`UPDATE oauth_tokens SET used_at = ${now - 700}`);
	await app.pruneOAuth(grant.env);
	assert.equal(grantCount(grant.sqlite), 0);
});

test("the consent page and the routes agree on the issuer on Node over plain HTTP", async (t) => {
	const { env } = await setup(t);
	env.CMAIL_RUNTIME = "node";
	// What Next hands a route handler: the bind address, with the scheme taken from x-forwarded-proto.
	for (const [proto, trust, expected] of [[null, undefined, "http://mail.lan:3000"], ["http", undefined, "http://mail.lan:3000"], ["https", "1", "https://mail.lan:3000"]]) {
		env.TRUST_PROXY = trust;
		const headers = new Headers({ Host: "mail.lan:3000", ...(proto ? { "x-forwarded-proto": proto } : {}) });
		const route = new Request(`${proto ?? "http"}://0.0.0.0:3000/oauth/token`, { headers });
		assert.deepEqual([app.publicOrigin(env, route), app.publicOrigin(env, app.requestFromHeaders(env, headers, "/oauth/authorize"))], [expected, expected]);
	}
});

test("a known assistant can sign in while its metadata cannot be fetched, a stranger cannot", async (t) => {
	const { db } = await setup(t);
	const blocked = { assertPublicHost: async () => {}, fetch: async () => new Response("<html>", { status: 403 }) };
	const ask = (clientId, redirect, network = blocked) => app.validateAuthorizeRequest(db, ORIGIN, authorizeQuery(clientId, { redirect_uri: redirect }), network);
	const codex = "https://chatgpt.com/oauth/codex/client.json";
	assert.equal((await ask(codex, "http://127.0.0.1:60624/callback")).request.client.name, "Codex");
	assert.equal((await ask(codex, "http://127.0.0.1:60624/callback")).kind, "ok");
	assert.equal((await ask(codex, "https://evil.example/callback")).kind, "error");
	assert.equal((await ask("https://chatgpt.com/oauth/client.json", "https://chatgpt.com/connector_platform_oauth_redirect")).kind, "ok");
	assert.equal((await ask("https://evil.example/client.json", "https://evil.example/callback")).kind, "error");
	// The live document replaces the built-in copy as soon as it can be read.
	const live = { ...blocked, fetch: async () => Response.json({ client_id: codex, client_name: "Codex 2", redirect_uris: ["http://127.0.0.1/new"] }) };
	assert.equal((await ask(codex, "http://127.0.0.1:1/new", live)).request.client.name, "Codex 2");
});

const connectionsPath = "/api/mcp/connections";
const overview = async session => (await app.connections(asUser(session, connectionsPath))).json();
const disconnect = (session, id) => app.disconnect(asUser(session, connectionsPath + "?id=" + id, { method: "DELETE" }));
const toolCall = (token, name, args = {}) => app.mcp(post("/mcp", JSON.stringify({
	jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
}), { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }));

test("MCP settings isolate accounts, record safe tool metadata and invalidate OAuth access and refresh", async t => {
	const grant = await approve(t);
	const { session, env, sqlite } = grant;
	const other = await app.createSession(env, "author");
	const pending = await overview(session);
	assert.equal(pending.connections[0].status, "pending");
	const { body } = await exchange(grant);
	assert.equal((await app.connections(asUser(body.access_token, connectionsPath))).status, 401);
	const call = await toolCall(body.access_token, "list_mailboxes");
	assert.equal(call.status, 200);
	assert.match(await call.text(), /delegate@example.com/);
	const failure = await toolCall(body.access_token, "list_labels", { mailbox: "sensitive@example.org" });
	assert.match(await failure.text(), /isError/);
	env.AGENT_RATE_LIMIT = { limit: async () => ({ success: false }) };
	assert.equal((await toolCall(body.access_token, "list_mailboxes")).status, 429);
	delete env.AGENT_RATE_LIMIT;
	const response = await app.connections(asUser(session, connectionsPath));
	assert.match(response.headers.get("cache-control"), /no-store/);
	const { connections, activity } = await response.json();
	assert.equal(connections.length, 1);
	const [item] = connections;
	assert.equal(item.source, "oauth");
	assert.equal(item.status, "active");
	assert.deepEqual(item.scopes, ["mcp:read"]);
	assert.deepEqual(item.mailboxIds, ["mb-delegate"]);
	assert.ok(item.lastUsedAt && Date.parse(item.expiresAt) > Date.now());
	assert.deepEqual(activity.map(event => event.status).sort(), ["error", "rate_limited", "success"]);
	assert.ok(activity.every(event => event.connectionId === item.id && event.durationMs >= 0));
	assert.equal(activity.find(event => event.status === "success").tool, "list_mailboxes");
	const saved = JSON.stringify(sqlite.prepare("SELECT metadata FROM audit_logs WHERE action='mcp.activity'").all());
	for (const secret of [grant.code, body.access_token, body.refresh_token, "sensitive@example.org", "delegate@example.com", "keyHash", "prefix"]) {
		assert.ok(!(saved + JSON.stringify({ connections, activity })).includes(secret));
	}
	assert.deepEqual(await overview(other), { connections: [], activity: [] });
	assert.equal((await disconnect(other, item.id)).status, 404);
	assert.equal((await disconnect(body.access_token, item.id)).status, 401);
	assert.ok(await principal(env, body.access_token));
	assert.equal((await disconnect(session, item.id)).status, 200);
	assert.equal(await principal(env, body.access_token), null);
	assert.equal((await refresh(grant, body.refresh_token)).body.error, "invalid_grant");
	const after = await overview(session);
	assert.deepEqual(after.connections, []);
	assert.ok(after.activity.some(event => event.status === "revoked" && event.connectionId === item.id));
	assert.equal((await disconnect(session, item.id)).status, 404);
});

test("MCP status accounts for refresh tokens and expired grants", async t => {
	const grant = await approve(t);
	await exchange(grant);
	grant.sqlite.exec("UPDATE oauth_tokens SET expires_at = 1 WHERE type = 'access'");
	assert.equal((await overview(grant.session)).connections[0].status, "active");
	grant.sqlite.exec("UPDATE oauth_tokens SET expires_at = 1 WHERE type = 'refresh'");
	assert.equal((await overview(grant.session)).connections[0].status, "expired");
});

test("MCP settings hide other credentials, honor current mailbox permissions and cancel pending approvals", async t => {
	const { env, session, sqlite } = await setup(t);
	const created = await app.createMcpKey(asUser(session, "/api/agent/mcp-keys", { method: "POST", body: JSON.stringify({
		name: "My key", scopes: ["mcp:read", "mcp:request-send"], mailboxIds: ["mb-delegate", "mb-team"],
	}) }));
	const { key, id } = await created.json();
	sqlite.exec(`
		DELETE FROM mailbox_access WHERE id = 'acc-1';
		INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('old', 'delegate', 'legacy', 'old', '!', '["read"]', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES ('d', 'delegate', 'mb-delegate', 'outbound', 'delegate@example.com', 'test@example.org', 'draft', 1);
	`);
	sqlite.prepare("INSERT INTO agent_send_approvals (id, draft_id, mailbox_id, user_id, request_key_id, revision, payload_hash, expires_at, created_at) VALUES ('a','d','mb-delegate','delegate',?,1,'hash',9999999999999,1)").run(id);
	const { connections } = await overview(session);
	assert.equal(connections.length, 1);
	assert.equal(connections[0].source, "key");
	assert.deepEqual(connections[0].mailboxIds, ["mb-delegate"]);
	assert.ok(!JSON.stringify(connections).includes(key.slice(0, 12)));
	assert.equal((await disconnect(session, "old")).status, 404);
	assert.equal((await disconnect(await app.createSession(env, "admin"), id)).status, 404);
	assert.ok(await principal(env, key));
	assert.equal((await disconnect(session, id)).status, 200);
	assert.equal(await principal(env, key), null);
	assert.equal(sqlite.prepare("SELECT status FROM agent_send_approvals WHERE id='a'").get().status, "cancelled");
	assert.equal((await overview(session)).activity[0].source, "key");
});

test("MCP history shows only the latest 100 events and strips unexpected fields", async t => {
	const { session, sqlite } = await setup(t);
	const add = sqlite.prepare("INSERT INTO audit_logs (id, actor_user_id, action, metadata, created_at) VALUES (?, 'delegate', 'mcp.activity', ?, ?)");
	for (let index = 1; index <= 101; index++) {
		add.run("event-" + index, JSON.stringify({
			connectionId: "old", name: "Archived", source: "oauth", tool: "list_mailboxes", status: "success",
			durationMs: 5, secret: "must not be returned",
		}), index);
	}
	const { activity } = await overview(session);
	assert.equal(activity.length, 100);
	assert.equal(activity[0].id, "event-101");
	assert.equal(activity.at(-1).id, "event-2");
	assert.ok(activity.every(event => !("secret" in event)));
});

test("only a primary administrator sees and can revoke their own administrative MCP keys", async t => {
	const { env, sqlite } = await setup(t);
	sqlite.exec(`INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at)
		VALUES ('management', 'mcp', 'admin', 'Manage accounts', 'prefix', '!', '["accounts"]', 1)`);
	const session = await app.createSession(env, "admin");
	assert.deepEqual((await overview(session)).connections, []);
	assert.equal((await disconnect(session, "management")).status, 404);
	sqlite.exec("UPDATE users SET is_primary_admin = 1 WHERE id = 'admin'");
	assert.deepEqual((await overview(session)).connections[0].scopes, ["accounts"]);
	assert.equal((await disconnect(session, "management")).status, 200);
});
