import { mcpResource } from "./origin-utils";
import { AUTHORIZATION_SCOPES, MCP_SCOPES } from "./scopes";

const CLIENT_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];

/** RFC 9728: what protects `/mcp` and who issues tokens for it. */
export function protectedResourceMetadata(origin: string) {
	return {
		resource: mcpResource(origin),
		authorization_servers: [origin],
		scopes_supported: MCP_SCOPES,
		bearer_methods_supported: ["header"],
		resource_name: "Cmail",
	};
}

/** RFC 8414. No id_tokens are issued, so there is deliberately no openid-configuration. */
export function authorizationServerMetadata(origin: string) {
	return {
		issuer: origin,
		authorization_endpoint: `${origin}/oauth/authorize`,
		token_endpoint: `${origin}/oauth/token`,
		registration_endpoint: `${origin}/oauth/register`,
		revocation_endpoint: `${origin}/oauth/revoke`,
		response_types_supported: ["code"],
		response_modes_supported: ["query"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
		revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
		scopes_supported: AUTHORIZATION_SCOPES,
		client_id_metadata_document_supported: true,
		authorization_response_iss_parameter_supported: true,
	};
}
