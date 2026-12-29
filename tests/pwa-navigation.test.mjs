import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://mail.example.com";
const deepLink = "/inbox/message-1?mailboxId=shared%2Fteam";

function worker({ fetch, clients } = {}) {
	const events = {};
	const self = {
		location: { origin },
		navigator: { language: "vi-VN" },
		addEventListener(type, listener) { events[type] = listener; },
		clients,
	};
	vm.runInNewContext(source, { self, fetch, URL, Response });
	return {
		navigate(overrides) {
			let result;
			events.fetch({
				request: { method: "GET", mode: "navigate", destination: "document", url: origin + deepLink, ...overrides },
				respondWith(promise) { result = promise; },
			});
			return result;
		},
		click(url) {
			let result;
			events.notificationclick({
				notification: { data: { url }, close() {} },
				waitUntil(promise) { result = promise; },
			});
			return result;
		},
	};
}

test("only failed top-level page navigations get a private-data-free offline page", async () => {
	const live = new Response("mail", { status: 403 });
	const { navigate } = worker({ fetch: async () => live });
	assert.equal(await navigate(), live);
	for (const request of [
		{ method: "POST" }, { mode: "cors" }, { destination: "iframe" },
		{ url: origin + "/api/messages" }, { url: origin + "/oauth/authorize" },
		{ url: origin + "/_next/static/script.js" }, { url: "https://elsewhere.example/" },
	]) assert.equal(navigate(request), undefined);

	const offline = worker({ fetch: async () => { throw new TypeError("offline"); } });
	const response = await offline.navigate();
	assert.equal(response.status, 503);
	assert.equal(response.headers.get("cache-control"), "no-store");
	const html = await response.text();
	assert.match(html, /<a href="">Thử lại<\/a>/);
	assert.doesNotMatch(html, /message-1|shared|mailboxId/);
});

test("notification clicks preserve mailbox selection and reject off-site links", async () => {
	const opened = [];
	const windows = [];
	const { click } = worker({ clients: {
		matchAll: async () => windows,
		openWindow: async (url) => opened.push(url),
	} });
	await click(deepLink);
	await click("//untrusted.example/");
	await click("javascript:alert(1)");
	assert.deepEqual(opened, [origin + deepLink, origin + "/inbox", origin + "/inbox"]);

	const actions = [];
	windows.push({
		url: origin + "/inbox",
		focus: async () => actions.push("focus"),
		navigate: async (url) => actions.push(url),
	});
	await click(deepLink);
	assert.deepEqual(actions, ["focus", origin + deepLink]);
	assert.equal(opened.length, 3);
});
