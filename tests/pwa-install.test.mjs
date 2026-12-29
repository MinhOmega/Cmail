import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadComponent } from "./helpers/dom-component.mjs";

const { default: manifest } = await loadComponent("src/app/manifest.ts", {
	"./home-server-utils": "export const getHomeBranding = () => globalThis.testBranding;",
});
const { PwaInstallProvider, PwaInstallSettings } = await loadComponent("src/components/pwa-install.tsx", {
	"@/components/icons": "export const Download = () => null;",
	"@/components/branding-provider": "export const useBranding = () => ({ appName: 'Team Mail' });",
});

test("the standalone manifest uses packaged icons with real dimensions and honors custom branding", async () => {
	globalThis.testBranding = { appName: "Cmail", hasCustomIcon: false };
	const config = await manifest();
	assert.equal(config.start_url, "/inbox");
	assert.equal(config.display, "standalone");
	assert.equal(config.scope, "/");
	assert.deepEqual(config.icons.map((icon) => icon.sizes), ["192x192", "512x512", "512x512"]);
	for (const icon of [...config.icons, { src: "/apple-touch-icon.png", sizes: "180x180" }]) {
		const data = readFileSync(new URL("../public" + icon.src, import.meta.url));
		assert.equal(data.readUInt32BE(16) + "x" + data.readUInt32BE(20), icon.sizes);
		if (icon.purpose === "maskable") assert.equal(data[25], 2, "launcher icon has no alpha channel");
	}
	globalThis.testBranding = { appName: "Team Mail", hasCustomIcon: true };
	const custom = await manifest();
	assert.equal(custom.name, "Team Mail");
	assert.ok(custom.icons.some((icon) => icon.src === "/api/branding/icon"));
});

function mount(t, { standalone = false, userAgent = "Chrome" } = {}) {
	window.matchMedia = () => ({ matches: standalone });
	window.isSecureContext = true;
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent } });
	const container = document.createElement("div");
	const root = createRoot(container);
	t.after(() => act(() => root.unmount()));
	function render(settings = true) {
		act(() => root.render(createElement(PwaInstallProvider, null, settings ? createElement(PwaInstallSettings) : null)));
	}
	return { render, container };
}

test("the install prompt survives navigation into settings and needs one explicit click", (t) => {
	const { render, container } = mount(t);
	render(false);
	let calls = 0;
	const event = new Event("beforeinstallprompt", { cancelable: true });
	event.prompt = async () => { calls++; };
	act(() => { window.dispatchEvent(event); });
	assert.equal(event.defaultPrevented, true);
	render();
	assert.equal(calls, 0);
	assert.equal(container.textContent, "Install Team Mail");
	act(() => container.querySelector("button").click());
	assert.equal(calls, 1);
	assert.equal(container.textContent, "");
});

test("iOS shows installation instructions only in the browser", (t) => {
	const browser = mount(t, { userAgent: "iPhone" });
	browser.render();
	assert.match(browser.container.textContent, /Add to Home Screen/);
	const installed = mount(t, { userAgent: "iPhone", standalone: true });
	installed.render();
	assert.equal(installed.container.textContent, "");
});
