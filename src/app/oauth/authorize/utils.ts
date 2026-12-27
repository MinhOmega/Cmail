import { loginPathFor } from "@/lib/oauth/return-path-utils";
import type { ConsentDecision } from "./types";

/** Keeps repeated parameters repeated, so validation can refuse them. */
export function toSearchParams(values: Record<string, string | string[] | undefined>): URLSearchParams {
	const parameters = new URLSearchParams();
	for (const [name, value] of Object.entries(values)) for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) parameters.append(name, item);
	return parameters;
}

/** Sends the decision and leaves for wherever the server says. Resolves to false when it could not be recorded. */
export async function submitDecision(decision: ConsentDecision): Promise<boolean> {
	// Authenticated by cookie only: that is the account the page showed.
	const response = await fetch("/api/oauth/authorize", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(decision),
	});
	if (response.status === 401) {
		window.location.assign(loginPathFor(`/oauth/authorize?${decision.query}`));
		return true;
	}
	if (response.status === 409) {
		// Another account became active in the meantime; show the page for that one.
		window.location.reload();
		return true;
	}
	const data = (await response.json().catch(() => ({}))) as { redirect?: string };
	if (!response.ok || !data.redirect) return false;
	window.location.assign(data.redirect);
	return true;
}
