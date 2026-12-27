import type { oauthClients } from "@/db/schema";
import type { McpScope } from "./scopes";

export type OAuthClientSource = "dcr" | "cimd";
export type OAuthClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export type OAuthClient = {
	clientId: string;
	name: string;
	redirectUris: string[];
	authMethod: OAuthClientAuthMethod;
	secretHash: string | null;
	source: OAuthClientSource;
};

export type OAuthClientRow = typeof oauthClients.$inferSelect;

/** Injectable network access, so client metadata documents can be tested offline. */
export type OAuthNetwork = {
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	/** Rejects when the host resolves to a private address. */
	assertPublicHost?: (hostname: string) => Promise<void>;
};

export type OAuthErrorCode =
	| "invalid_request"
	| "invalid_client"
	| "invalid_grant"
	| "invalid_scope"
	| "invalid_target"
	| "invalid_client_metadata"
	| "invalid_redirect_uri"
	| "unsupported_grant_type"
	| "unsupported_response_type"
	| "access_denied"
	| "temporarily_unavailable";

export type AuthorizeRequest = {
	client: OAuthClient;
	redirectUri: string;
	state: string | null;
	scopes: McpScope[];
	resource: string;
	codeChallenge: string;
};

export type AuthorizeResult =
	/** Show an error, never redirect: the client or its redirect URI is wrong, or the request is and the address is not a known one. */
	| { kind: "error"; reason: "client" | "redirect" | "request" }
	| { kind: "redirect"; url: string }
	| { kind: "ok"; request: AuthorizeRequest };

export type TokenResponse = {
	access_token: string;
	token_type: "Bearer";
	expires_in: number;
	refresh_token: string;
	scope: string;
};

export type ConnectedApp = {
	id: string;
	name: string;
	scopes: string[];
	mailboxIds: string[];
	createdAt: Date;
	lastUsedAt: Date | null;
};
