import type { SessionUser } from "@/lib/auth/types";

export type McpPrincipal = {
	/** A static key the user created, or a grant to an app that signed in with OAuth. */
	source: "key" | "oauth";
	/** The `api_keys` row behind either one. */
	keyId: string;
	connectionName?: string;
	user: SessionUser;
	scopes: string[];
	mailboxIds: string[];
};

export type McpConnection = {
	id: string;
	name: string;
	source: "key" | "oauth";
	scopes: string[];
	mailboxIds: string[];
	createdAt: string;
	lastUsedAt: string | null;
	expiresAt: string | null;
	status: "active" | "expired" | "pending";
};

export type McpOverview = {
	connections: McpConnection[];
	activity: import("./activity").McpEvent[];
};
