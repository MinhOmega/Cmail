import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "./helpers/dom-component.mjs";

const { useHotkeys } = await loadComponent("src/components/shortcuts/use-hotkeys.ts");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

// Mirrors the app: a page-level hook (MessageActions, "!" = report spam) mounted
// next to the provider hook ("g !" = go to Spam). Exercise both registration orders.
function Page({ log }) {
	useHotkeys([{ key: "!", label: "spam", category: "Message", action: () => log.push("report-spam") }]);
	return null;
}
function Provider({ log }) {
	useHotkeys([
		{ key: "g !", label: "go spam", category: "Navigation", action: () => log.push("go-spam") },
		{ key: "k", modifiers: ["meta", "ctrl"], label: "palette", category: "General", action: () => log.push("palette") },
	]);
	return null;
}
function press(key, options = {}) {
	document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
}

for (const [First, Second] of [[Page, Provider], [Provider, Page]]) {
	test(`g ! navigates without reporting spam when ${First.name} registers first`, async (t) => {
		const log = [];
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		t.after(async () => { await act(async () => root.unmount()); container.remove(); });
		await act(async () => { root.render(createElement("div", {}, createElement(First, { log }), createElement(Second, { log }))); });

		press("g");
		press("!");
		assert.deepEqual(log, ["go-spam"]);

		log.length = 0;
		press("!");
		assert.deepEqual(log, ["report-spam"], "a lone ! still reports spam");

		log.length = 0;
		press("k");
		assert.deepEqual(log, [], "bare k should not open the command palette");
		press("k", { ctrlKey: true });
		assert.deepEqual(log, ["palette"]);
	});
}
