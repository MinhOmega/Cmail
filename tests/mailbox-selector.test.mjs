import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "./helpers/dom-component.mjs";

const { HomeAccountMenu } = await loadComponent("src/app/home-account-menu.tsx", {
	"next/link": 'export default function Link(props) { return <a {...props} />; }',
	"next/navigation": 'export function usePathname() { return "/inbox"; } export function useRouter() { return { push: path => window.history.pushState({}, "", path) }; }',
	"@/hooks/use-current-user": "export function useCurrentUser() { return null; } export function clearCurrentUserCache() {}",
	"@/hooks/use-message-counts": 'export function useMessageCounts() { return { counts: { mailboxes: [{ mailboxId: "team", unread: 3 }] } }; }',
});
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
Object.defineProperty(globalThis, "localStorage", { value: window.localStorage, configurable: true });

test("search opens the owning inbox for active and newly discovered alias addresses", async (t) => {
	const primary = { id: "owner", localPart: "admin", hostname: "one.test", isPrimary: true, displayName: "Owner", senderAddresses: ["admin@one.test", "hello@one.test", "HELLO@one.test"] };
	const team = { id: "team", localPart: "team", hostname: "one.test", displayName: "Nguyễn Đình", type: "shared", senderAddresses: ["team@one.test", "team@two.test"] };
	let mailboxes = [primary];
	t.mock.method(globalThis, "fetch", async (url) => {
		if (url === "/api/auth/accounts") return Response.json({ accounts: [] });
		assert.equal(url, "/api/mailboxes");
		return mailboxes ? Response.json({ mailboxes }) : Response.json({ error: "Offline" }, { status: 503 });
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	const user = { id: "admin", email: "admin@one.test", name: "Owner", role: "admin" };
	await act(async () => root.render(createElement(HomeAccountMenu, { user })));
	const button = (text) => [...container.querySelectorAll("button")].find((element) => element.textContent === text);
	const toggle = () => act(async () => container.querySelector('button[aria-label="Open account menu"]').click());
	const search = (value) => act(async () => {
		const input = container.querySelector('input[type="search"]');
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});

	await toggle();
	await act(async () => button("Inboxes (1)").click());
	assert.match(container.querySelector('[aria-current="true"]').textContent, /admin@one.test/);
	assert.equal(container.querySelector("summary").textContent, "Aliases (1)");
	await search("HELLO@one");
	assert.ok(button("hello@one.test"));
	await act(async () => button("hello@one.test").click());
	assert.equal(localStorage.getItem("selected-mailbox-id"), "owner");

	mailboxes = [primary, team];
	await toggle();
	assert.ok(button("Inboxes (2)"));
	await search("nguyen dinh");
	assert.match(container.textContent, /Nguyễn Đình/);
	await search("two.test");
	assert.equal(container.querySelectorAll("details").length, 0);
	assert.match(container.textContent, /team@one\.test3/);
	await act(async () => button("team@two.test").click());
	assert.equal(localStorage.getItem("selected-mailbox-id"), "team");
	assert.equal(window.location.pathname, "/inbox");

	mailboxes = null;
	await toggle();
	assert.match(container.querySelector('[aria-current="true"]').textContent, /team@one.test/);
	await search("missing@one.test");
	assert.match(container.querySelector('[role="status"]').textContent, /No matching inboxes/);
	await toggle();
	mailboxes = [primary];
	await toggle();
	assert.equal(localStorage.getItem("selected-mailbox-id"), "owner");
	assert.doesNotMatch(container.textContent, /team@/);
});
