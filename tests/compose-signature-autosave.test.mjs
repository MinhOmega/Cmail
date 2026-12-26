import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { loadComponent } from "./helpers/dom-component.mjs";

const ui = `
import React from "react";
export function Button({children, size, variant, pill, ...props}) {return React.createElement("button",props,children);}
export const Input = React.forwardRef(function Input({size,variant,containerClassName,...props},ref){return React.createElement("input",{...props,ref});});
export function Label({children,...props}){return React.createElement("label",props,children);}
export function Select({children,containerClassName,...props}){return React.createElement("select",props,children);}
export function Tooltip({children}){return children;}
`;

const { ComposeForm } = await loadComponent("src/components/compose/compose-form.tsx", {
	"next/navigation": `export function useRouter() { return { push() {}, replace() {} }; }`,
	"@/components/language-provider": `export function useLanguage() { return { t(key) { return key; } }; }`,
	"@/components/mailbox-provider": `export function useSelectedMailbox() { return globalThis.__testMailboxes; }`,
	"@/components/compose/compose-context": `export function useCompose() { return { showNotice() {} }; }`,
	"@/lib/auth/client": `export function authFetch(...args) { return globalThis.__testFetch(...args); }`,
	"@/lib/messages/detail-cache": `export function clearMessageDetailCache() {}`,
	"@/components/sidebar-mobile-utils": `export function useIsMobile() { return false; }`,
	"@/components/ui/button": ui,
	"@/components/ui/input": ui,
	"@/components/ui/label": ui,
	"@/components/ui/select": ui,
	"@/components/ui/tooltip": ui,
	"./use-track-opens": `export function useTrackOpens() { return [false, () => {}]; }`,
	"./rich-text-editor": `
import React from "react";
export function RichTextEditor({ value, onChange, toolbarStart, toolbarEnd, footerContent, disabled }) {
	return React.createElement("div", {}, toolbarStart,
		React.createElement("textarea", { value: value || "", onChange: event => onChange(event.target.value), disabled }),
		toolbarEnd, footerContent);
}`,
	"./schedule-send-menu": `export function ScheduleSendMenu() { return null; }`,
	"@/components/follow-ups/follow-up-menu": `export function FollowUpMenu() { return null; }`,
	"@/components/agent/send-review": `export function SendReview() { return null; }`,
});
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const signatures = {
	HTML: '<div style="font-family: Arial, sans-serif"><strong>Tester</strong><br>Example Inc. · <a href="https://example.com">example.com</a></div>',
	"plain-text": "Tester\nExample Inc.",
	'"-- " plain-text': "-- \nTester\nExample Inc.",
};
const requests = [];
const response = (data, ok = true) => ({ ok, async json() { return data; } });
const draftRequests = () => requests.filter(request => request.url.startsWith("/api/drafts"));

beforeEach(t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	requests.length = 0;
	globalThis.__testFetch = async (url, { method = "GET", body } = {}) => {
		requests.push({ url, method, payload: typeof body === "string" ? JSON.parse(body) : body });
		if (url === "/api/attachment-policy") return response({ maxMb: 25, cloudThresholdBytes: 3000000 });
		if (url === "/api/drafts" || url === "/api/drafts/draft-1") return response({ draft: { id: "draft-1" } });
		if (url === "/api/drafts/draft-1/attachments") return response({ attachments: [{ id: "file-1", filename: "test.txt", size: 4 }] });
		return response({ error: "No delivery in tests" }, false);
	};
});

async function openNewMessage(t, signature) {
	const mailbox = { id: "mailbox-1", localPart: "tester", hostname: "example.com", displayName: "Tester",
		senderAddresses: ["tester@example.com"], signature };
	globalThis.__testMailboxes = { selectedMailbox: mailbox, setSelectedMailbox() {}, mailboxes: [mailbox] };
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	async function close() {
		if (!container.isConnected) return;
		await act(async () => root.unmount());
		container.remove();
	}
	t.after(close);
	await act(async () => { root.render(createElement(ComposeForm)); });
	const body = container.querySelector("textarea");
	assert.match(body.value, /Example Inc\./, "the composer starts with the signature");
	return { body, close, container };
}

async function input(field, value) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

const triggerAutosave = t => act(async () => { t.mock.timers.tick(1100); });

for (const [kind, signature] of Object.entries(signatures)) {
	test(`an untouched new message with a ${kind} signature leaves no draft`, async t => {
		const closedAtOnce = await openNewMessage(t, signature);
		await closedAtOnce.close(); // closing flushes a pending autosave
		const leftOpen = await openNewMessage(t, signature);
		await triggerAutosave(t);
		await leftOpen.close();
		assert.deepEqual(draftRequests(), []);
	});
}

for (const kind of ["HTML", "plain-text"]) {
	test(`a typed message with a ${kind} signature still autosaves`, async t => {
		const { body } = await openNewMessage(t, signatures[kind]);
		await input(body, `<div>Hello there</div>${body.value}`);
		await triggerAutosave(t);
		const drafts = draftRequests();
		assert.equal(drafts.length, 1, "one draft is saved");
		assert.equal(drafts[0].method, "POST");
		assert.match(drafts[0].payload.text, /Hello there/);
		assert.match(drafts[0].payload.text, /Example Inc\./, "the signature stays in the draft");
	});
}

test("sending during first autosave includes files that finished uploading while send waited", async t => {
	const { container, body } = await openNewMessage(t, signatures.HTML);
	await input(container.querySelector("#page-to"), "friend@example.com,");
	await input(body, "<div>See attached</div>");
	const fileInput = container.querySelector('input[type="file"]');
	Object.defineProperty(fileInput, "files", { value: [new File(["test"], "test.txt")] });
	await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
	const fetch = globalThis.__testFetch;
	const firstSave = Promise.withResolvers();
	globalThis.__testFetch = async (url, options) => {
		const result = await fetch(url, options);
		if (url === "/api/drafts") await firstSave.promise;
		return result;
	};
	await triggerAutosave(t);
	assert.equal(draftRequests()[0]?.method, "POST");
	await act(async () => {
		container.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	assert.ok(!requests.some(request => request.url === "/api/send"));
	await act(async () => firstSave.resolve());
	const upload = requests.find(request => request.url.endsWith("/attachments"));
	assert.equal(upload.payload.get("attachments").name, "test.txt");
	const send = requests.find(request => request.url === "/api/send");
	assert.equal(send.payload.get("draftId"), "draft-1");
	assert.equal(send.payload.has("attachments"), false, "already uploaded file must not be sent twice");
});

test("failed autosave clears the saved label until a later success", async t => {
	const { body, container } = await openNewMessage(t, signatures.HTML);
	await input(body, "Draft");
	await triggerAutosave(t);
	assert.match(container.textContent, /compose\.title\.saved/);
	const fetch = globalThis.__testFetch;
	globalThis.__testFetch = async () => response({}, false);
	await input(body, "Failed edit");
	await triggerAutosave(t);
	assert.doesNotMatch(container.textContent, /compose\.title\.saved/);
	globalThis.__testFetch = fetch;
	await input(body, "Saved edit");
	await triggerAutosave(t);
	assert.match(container.textContent, /compose\.title\.saved/);
});
