import { authFetch } from "@/lib/auth/client";
import type { ConnectedAppItem } from "./connected-apps-types";

export async function loadConnectedApps(): Promise<ConnectedAppItem[]> {
	const response = await authFetch("/api/oauth/grants");
	if (!response.ok) throw new Error("Could not load connected apps");
	return ((await response.json()) as { apps: ConnectedAppItem[] }).apps;
}

export async function revokeConnectedApp(id: string): Promise<void> {
	const response = await authFetch(`/api/oauth/grants?id=${encodeURIComponent(id)}`, { method: "DELETE" });
	// Already gone counts as revoked.
	if (!response.ok && response.status !== 404) throw new Error("Could not revoke the app");
}
