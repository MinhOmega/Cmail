import type { AppDatabase } from "@/db";
import { ADMIN_API_KEY_SCOPES } from "@/lib/api/scopes";
import { resolveAuthorizeClient } from "./clients";
import { isOwnResource, mcpResource } from "./origin-utils";
import { isKnownRedirect, redirectUriMatches, redirectWith } from "./redirect-utils";
import { MCP_SCOPES, requestedScopes } from "./scopes";
import type { AuthorizeResult, OAuthErrorCode, OAuthNetwork } from "./types";

const MAX_STATE_LENGTH = 4096;
const ADMIN_SCOPES = new Set<string>(ADMIN_API_KEY_SCOPES);
const SINGLE_PARAMETERS = ["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method"];

/**
 * Checks everything an authorization request says. The consent page and the decision endpoint both
 * call it, so nothing the browser sends back is trusted. Until the client and its redirect URI are
 * known to belong together the only answer is an error page.
 */
export async function validateAuthorizeRequest(db: AppDatabase, origin: string, parameters: URLSearchParams, network?: OAuthNetwork): Promise<AuthorizeResult> {
	const only = (name: string) => (parameters.getAll(name).length === 1 ? parameters.get(name) : null);
	const clientId = only("client_id");
	const client = clientId ? await resolveAuthorizeClient(db, clientId, network) : null;
	if (!client) return { kind: "error", reason: "client" };
	const redirectUri = only("redirect_uri");
	if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) return { kind: "error", reason: "redirect" };

	const state = only("state");
	// Anyone can register an address, so bouncing a bad request to it would make this an open redirector.
	const fail = (error: OAuthErrorCode, description: string): AuthorizeResult => isKnownRedirect(redirectUri)
		? { kind: "redirect", url: redirectWith(redirectUri, { error, error_description: description, state: state && state.length <= MAX_STATE_LENGTH ? state : null, iss: origin }) }
		: { kind: "error", reason: "request" };
	if (SINGLE_PARAMETERS.some((name) => parameters.getAll(name).length > 1)) return fail("invalid_request", "A parameter is repeated");
	if (state && state.length > MAX_STATE_LENGTH) return fail("invalid_request", "state is too long");
	if (parameters.get("response_type") !== "code") return fail("unsupported_response_type", "Only the code response type is supported");
	const codeChallenge = parameters.get("code_challenge") ?? "";
	if (parameters.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) return fail("invalid_request", "PKCE with the S256 method is required");
	if (!parameters.getAll("resource").every((value) => isOwnResource(origin, value))) return fail("invalid_target", "The resource is not served here");

	const requested = requestedScopes(parameters.get("scope"));
	if (requested.some((scope) => ADMIN_SCOPES.has(scope))) return fail("invalid_scope", "Administrative scopes are not available to connected apps");
	// Scopes from other vocabularies (openid) are ignored; asking only for those is an error.
	const scopes = requested.length ? MCP_SCOPES.filter((scope) => requested.includes(scope)) : [...MCP_SCOPES];
	if (!scopes.length) return fail("invalid_scope", "None of the requested scopes is supported");
	return { kind: "ok", request: { client, redirectUri, state, scopes, resource: mcpResource(origin), codeChallenge } };
}
