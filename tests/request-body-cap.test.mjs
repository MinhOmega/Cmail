import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app } = await loadApp("request-cap", `
	export * from "./src/lib/http/request.ts";
	export * from "./src/lib/http/errors.ts";
	export { POST as inbound } from "./src/app/api/inbound/route.ts";
	export { POST as resend } from "./src/app/api/inbound/resend/route.ts";
	export { signInbound, signInboundV2 } from "./src/lib/email/intake-signature.ts";
`, {
	mocks: {
		"@/lib/cloudflare": `export function getEnv() { return {
			INBOUND_WEBHOOK_SECRET: "local-test-secret", BUCKET: { head: async () => null, put: async () => {} }
		}; }`,
		"@/lib/email/intake": "export async function intakeIncomingMail(_env, input) { return { action: 'store', size: input.raw.byteLength }; }",
		"@/lib/email/inbound-attachments": "export async function inboundAttachmentLimitReasonFromRaw() { return null; }",
		"@/lib/domains/resend-receiving": "export async function getResendWebhookSecret() { return 'local-test-secret'; }",
		"@/lib/email/provider-intake": "export async function intakeProviderMail() { throw new Error('unexpected intake'); }",
		"@/lib/email/outbound-provider": "export async function getResendApiKey() { throw new Error('unexpected lookup'); }",
		"@/lib/email/resend-api": "export async function getReceivedEmail() { throw new Error('unexpected fetch'); }",
	},
});
const { readFormDataBody, readJsonBody, readRawBody, RequestBodyTooLargeError } = app;

function streamOf(chunks, onPull) {
	let index = 0;
	return new ReadableStream({
		pull(controller) {
			onPull?.(index);
			if (index >= chunks.length) return controller.close();
			controller.enqueue(chunks[index++]);
		},
	});
}

function streamingRequest(stream, headers = {}) {
	return new Request("http://localhost/x", { method: "POST", body: stream, headers, duplex: "half" });
}

test("a chunked body is cut off once it passes the cap, without reading the rest", async () => {
	let pulls = 0;
	const chunk = new Uint8Array(1024);
	// An endless stream: only the cap stops it.
	const stream = new ReadableStream({
		pull(controller) {
			pulls += 1;
			controller.enqueue(chunk);
		},
	});
	await assert.rejects(readRawBody(streamingRequest(stream), 10 * 1024), RequestBodyTooLargeError);
	assert.ok(pulls < 100, `stopped early (${pulls} pulls)`);
});

test("a declared Content-Length over the cap is refused before the body is read", async () => {
	let touched = false;
	const request = { headers: new Headers({ "content-length": "1000000" }), get body() { touched = true; return null; } };
	await assert.rejects(readRawBody(request, 1000), RequestBodyTooLargeError);
	assert.equal(touched, false);
});

test("bodies within the cap are returned intact", async () => {
	const body = await readRawBody(new Request("http://localhost/x", { method: "POST", body: "hello" }), 100);
	assert.equal(new TextDecoder().decode(body), "hello");
	assert.equal((await readRawBody(new Request("http://localhost/x"), 100)).byteLength, 0);
});

test("readJsonBody and readFormDataBody enforce the cap on undeclared lengths", async () => {
	const big = () => streamingRequest(streamOf([new Uint8Array(600), new Uint8Array(600)]));
	await assert.rejects(readJsonBody(big(), 1000), RequestBodyTooLargeError);
	await assert.rejects(readFormDataBody(big(), 1000), RequestBodyTooLargeError);
	assert.deepEqual(await readJsonBody(new Request("http://localhost/x", { method: "POST", body: '{"a":1}' }), 1000), { a: 1 });
});

test("an understated body is cancelled even when the sender stalls during cancellation", { timeout: 2000 }, async () => {
	let cancelled = false;
	const stream = new ReadableStream({
		start(controller) { controller.enqueue(new Uint8Array(12)); },
		cancel() { cancelled = true; return new Promise(() => {}); },
	});
	await assert.rejects(readRawBody(streamingRequest(stream, { "content-length": "1" }), 10), RequestBodyTooLargeError);
	assert.equal(cancelled, true);
	assert.equal(stream.locked, false);
});

test("exactly sized multipart form data keeps its original boundary and UTF-8 content", async () => {
	const form = new FormData();
	form.append("name", "Thư đến");
	const request = new Request("http://localhost/x", { method: "POST", body: form });
	const size = (await request.clone().arrayBuffer()).byteLength;
	assert.equal((await readFormDataBody(request, size)).get("name"), "Thư đến");
});

test("the Cmail relay refuses unsigned or oversized messages before consuming any bytes", async () => {
	const unread = (headers) => ({ headers: new Headers(headers), get body() { throw new Error("body was read"); } });
	assert.equal((await app.inbound(unread({}))).status, 401);
	const oversized = unread({ "x-cmail-signature": "present", "content-length": String(25 * 1024 * 1024 + 1) });
	assert.equal((await app.inbound(oversized)).status, 413);
});

test("Resend events use a separate 256 KiB cap before verification", async () => {
	const chunk = new Uint8Array(256 * 1024);
	assert.equal((await app.resend(streamingRequest(streamOf([chunk])))).status, 401);
	assert.equal((await app.resend(streamingRequest(streamOf([chunk, new Uint8Array(1)])))).status, 413);
});

test("the relay still verifies both Cmail signature versions over the original bytes", async () => {
	const from = "sender@example.net";
	const to = "owner@example.com";
	const bytes = new TextEncoder().encode("Subject: test\r\n\r\nThư đến");
	const headers = { "x-cmail-from": from, "x-cmail-to": to };
	const timestamp = String(Math.floor(Date.now() / 1000));
	for (const version of [1, 2]) {
		if (version === 2) headers["x-cmail-timestamp"] = timestamp;
		headers["x-cmail-signature"] = version === 1
			? await app.signInbound("local-test-secret", bytes.buffer, from, to)
			: await app.signInboundV2("local-test-secret", bytes.buffer, from, to, "{}", timestamp);
		const response = await app.inbound(streamingRequest(streamOf([bytes.subarray(0, 4), bytes.subarray(4)]), headers));
		assert.equal(response.status, 200);
		assert.equal((await response.json()).size, bytes.byteLength);
	}
});
