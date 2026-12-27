import type { SessionUser } from "@/lib/auth/types";

export type McpPrincipal = {
	/** A static key the user created, or a grant to an app that signed in with OAuth. */
	source: "key" | "oauth";
	/** The `api_keys` row behind either one. */
	keyId: string;
	user: SessionUser;
	scopes: string[];
	mailboxIds: string[];
};
