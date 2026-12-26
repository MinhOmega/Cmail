import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

// Every cookie-authenticated handler resolves its user through getCurrentUser (src/lib/auth/cookies.ts),
// which refuses a state-changing request whose origin is not the app's own. Bearer tokens are exempt.
const { app } = await loadApp("mutation-origin", `
	export { getCurrentUser, requireUser } from "./src/lib/auth/cookies.ts";
	export { isForeignBrowserRequest, isSameOriginRequest } from "./src/lib/auth/origin.ts";`, {
	mocks: {
		"next/headers": "export async function cookies(){return {get:(name)=>name==='ep_session'?{value:'tok'}:undefined}}",
		"@/lib/auth/session": "export const SESSION_COOKIE='ep_session'; export async function getUserFromSession(env, token){return token==='tok'||token==='bearer'?{id:'u1',disabled:false}:null}",
	},
});
const call = (method, headers = {}) => app.getCurrentUser({}, new Request("https://mail.example.com/api/x", { method, headers }));

test("a cookie session is refused on a mutation from another origin", async () => {
	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		assert.equal(await call(method), null, `${method} without origin headers`);
		assert.equal(await call(method, { Origin: "https://evil.example.net" }), null);
		assert.equal(await call(method, { "Sec-Fetch-Site": "same-site" }), null, "sibling subdomain");
		assert.equal(await call(method, { "Sec-Fetch-Site": "cross-site" }), null);
		assert.ok(await call(method, { "Sec-Fetch-Site": "same-origin" }), `${method} same-origin`);
		assert.ok(await call(method, { Origin: "https://mail.example.com" }), `${method} matching Origin`);
	}
});

test("reads and bearer-token requests are unaffected", async () => {
	assert.ok(await call("GET"));
	assert.ok(await call("GET", { "Sec-Fetch-Site": "cross-site" }));
	assert.ok(await call("POST", { Authorization: "Bearer bearer" }));
	await assert.rejects(app.requireUser({}, new Request("https://mail.example.com/api/x", { method: "POST" })));
});

// On the Node server Next builds request.url from the bind address, so the expected origin comes from
// APP_URL, or from Host plus a trusted x-forwarded-proto, never from request.url.
const node = (env, run) => {
	globalThis.__cmailNodeEnv = { CMAIL_RUNTIME: "node", ...env };
	try { return run(); } finally { delete globalThis.__cmailNodeEnv; }
};
const nodeCall = (env, headers, method = "POST") => node(env, () => app.getCurrentUser({}, new Request("http://0.0.0.0:3000/api/x", { method, headers })));

test("Node behind APP_URL: the public origin is accepted, the bind address and others are not", async () => {
	const env = { APP_URL: "https://mail.example.com" };
	assert.ok(await nodeCall(env, { Origin: "https://mail.example.com", host: "127.0.0.1:3000" }));
	assert.ok(await nodeCall(env, { "Sec-Fetch-Site": "same-origin" }));
	assert.equal(await nodeCall(env, { Origin: "http://0.0.0.0:3000" }), null);
	assert.equal(await nodeCall(env, { Origin: "https://evil.example.net" }), null);
	assert.equal(await nodeCall(env, { "Sec-Fetch-Site": "same-site", Origin: "https://mail.example.com" }), null);
});

test("Node without APP_URL: Host is the origin, a proxy's scheme counts only under TRUST_PROXY", async () => {
	assert.ok(await nodeCall({}, { Origin: "http://mail.example.com:3000", host: "mail.example.com:3000" }));
	assert.equal(await nodeCall({}, { Origin: "http://0.0.0.0:3000", host: "mail.example.com:3000" }), null);
	assert.equal(await nodeCall({}, { Origin: "https://evil.example.net", host: "mail.example.com:3000" }), null);
	const proxied = { host: "mail.example.com", "x-forwarded-proto": "https" };
	assert.ok(await nodeCall({ TRUST_PROXY: "1" }, { ...proxied, Origin: "https://mail.example.com" }));
	assert.equal(await nodeCall({ TRUST_PROXY: "1" }, { ...proxied, Origin: "http://mail.example.com" }), null);
	// Without a trusted proxy the forwarded scheme is attacker-controlled and ignored.
	assert.equal(await nodeCall({}, { ...proxied, Origin: "https://mail.example.com" }), null);
	assert.ok(await nodeCall({}, { ...proxied, Origin: "http://mail.example.com" }));
});

test("a request with neither Origin nor Sec-Fetch-Site is refused, on Workers and on Node", async () => {
	assert.equal(await call("POST"), null);
	assert.equal(await nodeCall({ APP_URL: "https://mail.example.com" }, {}), null);
	assert.equal(await nodeCall({}, { host: "mail.example.com" }), null);
	assert.equal(await nodeCall({}, { host: "mail.example.com", "Sec-Fetch-Site": "none" }), null);
});

test("the account switcher uses the same strict check, with no bearer or missing-Origin exemption", () => {
	const strict = (env, headers) => node(env, () => app.isSameOriginRequest(new Request("http://0.0.0.0:3000/api/auth/switch", { method: "POST", headers })));
	assert.equal(strict({ APP_URL: "https://mail.example.com" }, {}), false);
	assert.equal(strict({ APP_URL: "https://mail.example.com" }, { Authorization: "Bearer x" }), false);
	assert.equal(strict({ APP_URL: "https://mail.example.com" }, { Origin: "https://mail.example.com" }), true);
	assert.equal(strict({ APP_URL: "https://mail.example.com" }, { Origin: "https://evil.example.com" }), false);
	assert.equal(strict({}, { host: "mail.example.com:3000", Origin: "http://mail.example.com:3000" }), true);
});

test("sign-in rejects a foreign browser but accepts scripts and each Worker's own hostname", () => {
	for (const origin of ["https://mail.example.com", "https://mail.example.org"]) {
		const signIn = (headers) => app.isForeignBrowserRequest(new Request(origin + "/api/auth/login", { method: "POST", headers }));
		assert.equal(signIn({}), false);
		assert.equal(signIn({ Origin: origin }), false);
		assert.equal(signIn({ Origin: "https://foreign.example.net" }), true);
		assert.equal(signIn({ "Sec-Fetch-Site": "same-site" }), true);
	}
});
