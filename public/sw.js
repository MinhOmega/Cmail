self.addEventListener("install", (event) => {
	event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
	event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
	if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

// Keep the fallback in the worker. No cached mail, HTML snapshots, session data or API responses.
function offlinePage() {
	const vi = self.navigator.language?.startsWith("vi");
	const heading = vi ? "Không có kết nối mạng" : "You’re offline";
	const description = vi ? "Kết nối lại để mở hộp thư." : "Reconnect to open your inbox.";
	const retry = vi ? "Thử lại" : "Try again";
	return new Response(`<!doctype html>
<html lang="${vi ? "vi" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading}</title>
<style>
body {margin:0; display:grid; min-height:100dvh; place-items:center; text-align:center; background:#f6f8fc; color:#202124; font:1rem system-ui,sans-serif}
main {padding:2rem}
h1 {font-size:1.5rem; margin:0 0 .5rem}
p {margin:0 0 1.5rem}
a {display:inline-block; padding:.75rem 1.5rem; border-radius:2rem; color:white; background:#0b57d0; font-weight:600; text-decoration:none}
@media (prefers-color-scheme:dark) {body {color:#e8eaed; background:#202124} a {color:#202124; background:#8ab4f8}}
</style>
</head>
<body><main><h1>${heading}</h1><p>${description}</p><a href="">${retry}</a></main></body>
</html>`, {
		status: 503,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
		},
	});
}

self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (request.method !== "GET" || request.mode !== "navigate" || request.destination !== "document") return;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin || /^\/(api|_next|oauth)(\/|$)/.test(url.pathname)) return;
	// Preserve redirects and HTTP errors. Only a failed network request gets the retry page.
	event.respondWith(fetch(request).catch(offlinePage));
});

const DEFAULT_NOTIFICATION = {
	title: "New email",
	body: "You have a new message",
	icon: "/icon-192.png",
	badge: "/icon-96.png",
	url: "/inbox",
};

async function syncAppBadge() {
	if (!("setAppBadge" in self.navigator)) return;
	try {
		const response = await fetch("/api/messages/counts", { credentials: "include" });
		if (!response.ok) return;
		const unread = (await response.json())?.counts?.folders?.inbox?.unread;
		if (typeof unread !== "number") return;
		await (unread > 0 ? self.navigator.setAppBadge(unread) : self.navigator.clearAppBadge());
	} catch {
		// Leave the badge as it was when the network is down or the API rejects outside an installed app.
	}
}

self.addEventListener("push", (event) => {
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			if (windows.some((client) => client.visibilityState === "visible")) return;

			let payload = DEFAULT_NOTIFICATION;
			try {
				payload = { ...DEFAULT_NOTIFICATION, ...(event.data?.json() ?? {}) };
			} catch {
				// Keep the generic notification if a provider delivers an empty or malformed payload.
			}

			await Promise.all([
				self.registration.showNotification(payload.title, {
					body: payload.body,
					icon: payload.icon,
					badge: payload.badge,
					tag: payload.tag,
					data: { url: payload.url },
				}),
				syncAppBadge(),
			]);
		})(),
	);
});

function notificationTarget(url) {
	try {
		const target = new URL(url || DEFAULT_NOTIFICATION.url, self.location.origin);
		if (target.origin === self.location.origin && /^https?:$/.test(target.protocol)) return target.href;
	} catch {
		// Invalid or cross-origin targets fall back to this installation's inbox.
	}
	return new URL(DEFAULT_NOTIFICATION.url, self.location.origin).href;
}

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const target = notificationTarget(event.notification.data?.url);
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			for (const client of windows) {
				if (new URL(client.url).origin !== self.location.origin || !client.navigate) continue;
				try {
					await client.focus();
					await client.navigate(target);
					return;
				} catch {
					// A window can close between matchAll and focus. Try the next one.
				}
			}
			await self.clients.openWindow(target);
		})(),
	);
});
