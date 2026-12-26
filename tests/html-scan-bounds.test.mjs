import assert from "node:assert/strict";
import test from "node:test";

import { extractUnsubscribeUrlFromRaw } from "../src/lib/email/unsubscribe.ts";
import { analyzeUrls } from "../src/lib/spam/analyzers/urls.ts";

const prepared = { urlDomains: [] };
const time = (fn) => {
	const started = Date.now();
	fn();
	return Date.now() - started;
};

test("many unclosed anchors do not make the spam link check quadratic", () => {
	const html = "<a ".repeat(80_000);
	assert.ok(time(() => analyzeUrls({ html }, prepared)) < 1500);
	const withHref = '<a href="http://x.example/'.repeat(8_000);
	assert.ok(time(() => analyzeUrls({ html: withHref }, prepared)) < 1500);
});

test("an unterminated List-Unsubscribe header does not rescan every bracket", () => {
	const raw = new TextEncoder().encode("List-Unsubscribe: " + "<".repeat(64_000)).buffer;
	assert.ok(time(() => assert.equal(extractUnsubscribeUrlFromRaw(raw), null)) < 1500);
});

test("mismatched displayed links and valid List-Unsubscribe URLs are still recognized", () => {
	const mismatch = '<a href="https://evil.example/x">https://bank.example/login</a>';
	assert.equal(analyzeUrls({ html: mismatch }, prepared).some((s) => s.id === "displayed_link_mismatch"), true);
	const raw = new TextEncoder().encode("List-Unsubscribe: <mailto:leave@example.com>, <https://x.example/unsub?id=1>\r\n\r\n").buffer;
	assert.equal(extractUnsubscribeUrlFromRaw(raw), "https://x.example/unsub?id=1");
});
