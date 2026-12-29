"use client";

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useBranding } from "@/components/branding-provider";
import { Download } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";

type InstallPrompt = Event & { prompt(): Promise<unknown> };
const InstallContext = createContext<(() => void) | null>(null);

// Chromium can fire beforeinstallprompt long before the user opens Settings.
export function PwaInstallProvider({ children }: { children: ReactNode }) {
	const [prompt, setPrompt] = useState<InstallPrompt | null>(null);

	useEffect(() => {
		if (isStandalone()) return;
		function capture(event: Event) {
			if (!("prompt" in event) || typeof event.prompt !== "function") return;
			event.preventDefault();
			setPrompt(event as InstallPrompt);
		}
		const clear = () => setPrompt(null);
		window.addEventListener("beforeinstallprompt", capture);
		window.addEventListener("appinstalled", clear);
		return () => {
			window.removeEventListener("beforeinstallprompt", capture);
			window.removeEventListener("appinstalled", clear);
		};
	}, []);

	function install() {
		if (!prompt) return;
		setPrompt(null); // Each event can only be used for one prompt, even after dismissal.
		void prompt.prompt().catch((error) => console.warn("Unable to show install prompt", error));
	}

	return <InstallContext.Provider value={prompt ? install : null}>{children}</InstallContext.Provider>;
}

function isStandalone() {
	return window.matchMedia("(display-mode: standalone)").matches ||
		("standalone" in navigator && navigator.standalone === true);
}

function isIosBrowser() {
	return window.isSecureContext && !isStandalone() && (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
		(/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
}

const subscribeToPlatform = () => () => {};

export function PwaInstallSettings() {
	const { t } = useLanguage();
	const { appName } = useBranding();
	const install = useContext(InstallContext);
	const ios = useSyncExternalStore(subscribeToPlatform, isIosBrowser, () => false);
	if (!install && !ios) return null;

	const label = t("pwa.install", { app: appName });
	return install ? (
		<Button type="button" variant="outline" className="mt-4 max-w-full" onClick={install}>
			<Download aria-hidden="true" className="size-4 shrink-0" />
			<span className="truncate">{label}</span>
		</Button>
	) : (
		<div className="mt-4 rounded-xl bg-neutral-50 p-4 text-sm">
			<p className="font-medium text-neutral-900">{label}</p>
			<p className="mt-1 text-neutral-500">{t("pwa.installIos")}</p>
		</div>
	);
}
