import type { NewMessageEvent } from "./message-realtime-types";
import { hasActivePushSubscription } from "@/lib/push/client";
import { getClientSessionToken } from "@/lib/auth/client";
import { messageNotificationContent } from "@/lib/realtime/message-notification";

export const REALTIME_FALLBACK_INTERVAL_MS = 60_000;
export const REALTIME_HEARTBEAT_INTERVAL_MS = 25_000;
export const REALTIME_RECONNECT_MAX_MS = 30_000;
const BROWSER_NOTIFICATIONS_ENABLED_KEY = "cmail:browser-notifications-enabled";

export function areBrowserNotificationsEnabled(): boolean {
	try {
		return window.localStorage.getItem(BROWSER_NOTIFICATIONS_ENABLED_KEY) !== "false";
	} catch {
		return true;
	}
}

export function setBrowserNotificationsEnabled(enabled: boolean): void {
	window.localStorage.setItem(BROWSER_NOTIFICATIONS_ENABLED_KEY, String(enabled));
}

export function getRealtimeWebSocketUrl(): string {
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	return `${protocol}//${window.location.host}/api/realtime`;
}

export function getReconnectDelay(attempt: number): number {
	return Math.min(1_000 * 2 ** attempt, REALTIME_RECONNECT_MAX_MS);
}

export function parseNewMessageEvent(value: string): NewMessageEvent | null {
	try {
		const payload = JSON.parse(value) as Partial<NewMessageEvent>;
		if (
			payload.type !== "new_message" ||
			typeof payload.messageId !== "string" ||
			typeof payload.mailboxId !== "string" ||
			typeof payload.from !== "string"
		) {
			return null;
		}

		return {
			type: "new_message",
			messageId: payload.messageId,
			mailboxId: payload.mailboxId,
			mailboxAddress: typeof payload.mailboxAddress === "string" ? payload.mailboxAddress : undefined,
			mailboxName: typeof payload.mailboxName === "string" ? payload.mailboxName : null,
			deliveredAddress: typeof payload.deliveredAddress === "string" ? payload.deliveredAddress : undefined,
			from: payload.from,
			fromName: typeof payload.fromName === "string" ? payload.fromName : null,
			subject: typeof payload.subject === "string" ? payload.subject : null,
		};
	} catch {
		return null;
	}
}

export async function showBrowserNewMessageNotification(event: NewMessageEvent): Promise<void> {
	if (
		typeof Notification === "undefined" ||
		Notification.permission !== "granted" ||
		!areBrowserNotificationsEnabled() ||
		document.visibilityState === "visible"
	) {
		return;
	}
	const token = getClientSessionToken();
	if (!token || await hasActivePushSubscription().catch(() => false) || token !== getClientSessionToken()) return;

	try {
		const content = messageNotificationContent(event);
		const notification = new Notification(content.title, {
			body: content.body,
			icon: "/icon-96.png",
			tag: content.tag,
		});
		notification.onclick = () => {
			window.focus();
			window.location.assign(content.url);
			notification.close();
		};
	} catch {
		// The in-app new message popup still handles this email.
	}
}
