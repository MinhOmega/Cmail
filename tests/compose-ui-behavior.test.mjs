import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "./helpers/dom-component.mjs";

const passthroughUi = `
import React from "react";
import { createPortal } from "react-dom";
export function Button({children, size, variant, pill, ...p}) { return React.createElement("button", p, children); }
export function Input({size, variant, containerClassName, ...p}) { return React.createElement("input", p); }
export function Label({children, ...p}) { return React.createElement("label", p, children); }
export function Textarea(p) { return React.createElement("textarea", p); }
export function Dialog({open, onOpenChange, children}) { return open ? children : null; }
export function DialogContent({children}) { return createPortal(React.createElement("div", {role: "dialog"}, children), document.body); }
export function DialogHeader({children}) { return React.createElement("div", {}, children); }
export function DialogTitle({children}) { return React.createElement("h2", {}, children); }
export function DialogFooter({children}) { return React.createElement("div", {}, children); }
`;
const language = `export function useLanguage() { return { t: (key) => key }; }`;

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

test("submitting the new-template dialog does not submit the surrounding composer form", async (t) => {
	globalThis.__fetchLog = [];
	const { NewTemplateDialog } = await loadComponent("src/components/compose/new-template-dialog.tsx", {
		"@/components/language-provider": language,
		"@/components/ui/button": passthroughUi,
		"@/components/ui/dialog": passthroughUi,
		"@/components/ui/input": passthroughUi,
		"@/components/ui/label": passthroughUi,
		"@/components/ui/textarea": passthroughUi,
		"@/lib/auth/client": `export async function authFetch(url) { globalThis.__fetchLog.push(url); return { ok: true, async json() { return {}; } }; }`,
	});
	let composerSubmits = 0;
	await mount(t, createElement("form", { onSubmit: (event) => { event.preventDefault(); composerSubmits++; } },
		createElement(NewTemplateDialog, { open: true, onOpenChange() {}, mailboxId: "m", from: "a@example.com" })));
	const dialogForm = document.querySelector('[role="dialog"] form');
	assert.ok(dialogForm, "template form renders inside the composer form");
	await act(async () => { dialogForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
	assert.deepEqual(globalThis.__fetchLog, ["/api/templates"], "the template is saved");
	assert.equal(composerSubmits, 0, "the composer form must not receive the submit");
});

test("bulk bar asks before deleting forever and does nothing when declined", async (t) => {
	globalThis.__bulk = { calls: [], confirmed: [], answer: false };
	t.mock.method(window, "confirm", (text) => { globalThis.__bulk.confirmed.push(text); return globalThis.__bulk.answer; });
	const { BulkMessageActionBar } = await loadComponent("src/components/messages/bulk-message-action-bar.tsx", {
		"@/components/language-provider": language,
		"./bulk-message-toolbar": `
import React from "react";
export function BulkMessageToolbar({ onAction }) { return React.createElement("button", { "data-delete": true, onClick: () => onAction("delete") }, "Delete forever"); }`,
		"./utils": `export async function runBulkMessageAction(ids, action) { globalThis.__bulk.calls.push([ids, action]); }`,
	});
	const cleared = [];
	const container = await mount(t, createElement(BulkMessageActionBar, {
		folder: "trash",
		selectedMessages: [{ id: "a", read: true }, { id: "b", read: true }],
		onClearSelection: () => cleared.push(true),
	}));
	await act(async () => { container.querySelector("[data-delete]").click(); });
	assert.equal(globalThis.__bulk.confirmed.length, 1, "a confirmation is shown");
	assert.deepEqual(globalThis.__bulk.calls, [], "declining deletes nothing");

	globalThis.__bulk.answer = true;
	await act(async () => { container.querySelector("[data-delete]").click(); });
	assert.deepEqual(globalThis.__bulk.calls, [[["a", "b"], "delete"]]);
});

test("an editor echo keeps the caret while a different draft replaces the body safely", async t => {
	const { RichTextEditor } = await loadComponent("src/components/compose/rich-text-editor.tsx", {
		"@/components/language-provider": language,
		"@/components/ui/tooltip": `export function Tooltip({ children }) { return children; }`,
	});
	const { useState, createRef, useImperativeHandle } = await import("react");
	const draft = createRef();
	function Composer() {
		const [body, setBody] = useState("");
		useImperativeHandle(draft, () => ({ replaceBody: setBody }), []);
		return createElement(RichTextEditor, { value: body, onChange: setBody });
	}
	const container = await mount(t, createElement(Composer));
	const editor = container.querySelector('[contenteditable="true"]');
	editor.innerHTML = '<b data-extension="yes">Hello</b>';
	const text = editor.firstChild.firstChild;
	const selection = window.getSelection();
	selection.collapse(text, 3);
	await act(async () => { editor.dispatchEvent(new Event("input", { bubbles: true })); });
	assert.equal(selection.anchorNode, text);
	assert.equal(selection.anchorOffset, 3);
	await act(async () => { draft.current.replaceBody("<b>Loaded</b><script>bad()</script>"); });
	assert.equal(editor.textContent, "Loaded");
	assert.equal(editor.querySelector("script"), null);
});

test("the remote content control remains labeled when the reader changes their choice", async t => {
	const { EmailHtmlRenderer } = await loadComponent("src/components/messages/email-html-renderer.tsx", {
		"@/components/language-provider": language,
	});
	const container = await mount(t, createElement(EmailHtmlRenderer, {
		html: '<img src="https://remote.example/image.png">',
	}));
	const button = container.querySelector("button");
	assert.equal(button.textContent, "message.allowRemote");
	await act(async () => { button.click(); });
	assert.equal(button.textContent, "message.blockRemote");
	await act(async () => { button.click(); });
	assert.equal(button.textContent, "message.allowRemote");
});
