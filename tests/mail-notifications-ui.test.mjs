import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "./helpers/dom-component.mjs";

const stubs = {
	"next/link": `export default function Link({ prefetch, ...props }) { return <a {...props} />; }`,
	"@/hooks/use-message-counts": `export function useMessageCounts() { return { counts: { folders: { inbox: { unread: 2 } } } }; }`,
	"@/components/mailbox-provider": `export function useSelectedMailbox() {
		const mailboxes = [
			{ id: "primary", displayName: "Me", localPart: "me", hostname: "example.org", senderAddresses: ["hello@example.org"] },
			{ id: "shared", displayName: "Team", localPart: "team", hostname: "example.org" }
		];
		return { mailboxes, selectedMailbox: mailboxes[0], refreshMailboxes() {} };
	}`,
	"@/lib/auth/client": `export const AUTH_SESSION_CHANGED_EVENT = "session"; export const authFetch = (...args) => fetch(...args);`,
};
const { NewMessagePopup } = await loadComponent("src/components/new-message-popup.tsx", stubs);
const { MailNotifications } = await loadComponent("src/components/mail-notifications.tsx", stubs);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

async function render(t, element) {
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	});
	await act(async () => root.render(createElement(QueryClientProvider, { client }, element)));
	return container;
}

test("the live popup identifies the address, receiving inbox, subject and full sender", async (t) => {
	const notification = {
		type: "new_message", messageId: "mail", mailboxId: "shared", mailboxName: "Team", mailboxAddress: "team@example.org",
		deliveredAddress: "hello@alias.test", subject: "Your invoice", fromName: "Maya", from: "maya@example.net",
	};
	const dismiss = t.mock.fn();
	const container = await render(t, createElement(NewMessagePopup, { notification, onDismiss: dismiss }));
	assert.match(container.textContent, /Team/);
	assert.match(container.textContent, /To hello@alias.test → team@example.org/);
	assert.match(container.textContent, /Your invoice/);
	assert.match(container.textContent, /From Maya <maya@example.net>/);
	assert.equal(container.querySelector("a").getAttribute("href"), "/inbox/mail?mailboxId=shared");
	await act(async () => container.querySelector("button").click());
	assert.equal(dismiss.mock.callCount(), 1);
});

test("the bell loads across inboxes only when opened and links to the authorized mailbox", async (t) => {
	const request = t.mock.method(globalThis, "fetch", async () => Response.json({
		messages: [
			{ id: "mail-1", mailboxId: "shared", fromAddr: "sender@ext.test", toAddr: "team@example.org", subject: null, createdAt: "2026-11-15T00:00:00Z" },
			{ id: "mail-2", mailboxId: "primary", fromAddr: "other@ext.test", toAddr: "Hello <hello@example.org>", subject: "Proposal", createdAt: "2026-10-02T00:00:00Z" },
			{ id: "mail-3", mailboxId: "removed", fromAddr: "private@ext.test", subject: "Hidden" },
		],
		total: 3,
	}));
	const container = await render(t, createElement(MailNotifications));
	const bell = container.querySelector("button");
	assert.equal(request.mock.callCount(), 0);
	assert.match(bell.getAttribute("aria-label"), /Notifications.*Unread.*2/);
	await act(async () => bell.click());
	await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	const url = new URL(request.mock.calls[0].arguments[0], "https://mail.example/");
	assert.equal(url.pathname, "/api/messages");
	assert.equal(url.searchParams.get("read"), "unread");
	assert.equal(url.searchParams.get("status"), "received");
	assert.equal(url.searchParams.get("direction"), "inbound");
	assert.equal(url.searchParams.has("mailboxId"), false);
	assert.deepEqual([...container.querySelectorAll("a")].map((link) => link.getAttribute("href")), [
		"/inbox/mail-1?mailboxId=shared", "/inbox/mail-2?mailboxId=primary",
	]);
	assert.match(container.textContent, /To team@example.org/);
	assert.match(container.textContent, /To hello@example.org → me@example.org/);
	assert.match(container.textContent, /\(no subject\)/);
	assert.doesNotMatch(container.textContent, /Hidden|private@ext/);
	await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
	assert.equal(bell.getAttribute("aria-expanded"), "false");
	assert.equal(document.activeElement, bell);
});
