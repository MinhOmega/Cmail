import { expectedRequestOrigin } from "@/lib/auth/origin";
import { isNodeRuntime } from "@/lib/runtime";
import { MCP_SCOPES } from "./scopes";

type RequestLike = Pick<Request, "url" | "headers">;

function parseAppUrl(env: Pick<CloudflareEnv, "APP_URL">): URL | null {
	return env.APP_URL ? new URL(env.APP_URL) : null;
}

/**
 * The public origin this request was made to, or null when APP_URL is set and the request names
 * another host. Without APP_URL one deployment can serve several domains, each its own issuer.
 */
export function publicOrigin(env: Pick<CloudflareEnv, "APP_URL">, request: RequestLike): string | null {
	const appUrl = parseAppUrl(env);
	if (!appUrl) return expectedRequestOrigin(request);
	const forwardedHost = (request.headers.get("x-forwarded-host")?.split(",")[0] ?? request.headers.get("Host") ?? "").trim();
	return forwardedHost === appUrl.host || new URL(request.url).host === appUrl.host ? appUrl.origin : null;
}

/**
 * A server component has headers but no URL; rebuild enough of one for `publicOrigin`. On Node it must
 * be the URL Next gives route handlers (https only when x-forwarded-proto says so), or the consent page
 * and the token endpoint would disagree about the issuer over plain HTTP.
 */
export function requestFromHeaders(env: Pick<CloudflareEnv, "CMAIL_RUNTIME">, headers: Headers, path: string): RequestLike {
	const host = headers.get("Host")?.trim() || "localhost";
	const forwardedProto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
	if (isNodeRuntime(env)) return { url: `${forwardedProto === "https" ? "https" : "http"}://${host}${path}`, headers };
	const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
	const protocol = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : local ? "http" : "https";
	return { url: `${protocol}://${host}${path}`, headers };
}

export function mcpResource(origin: string): string {
	return `${origin}/mcp`;
}

/** Clients name the resource with or without the path and with or without a trailing slash. */
export function isOwnResource(origin: string, value: string): boolean {
	try {
		const url = new URL(value);
		return url.origin === origin && !url.search && !url.hash && !url.username && !url.password && ["/", "/mcp", "/mcp/"].includes(url.pathname);
	} catch {
		return false;
	}
}

/** Points an unauthenticated MCP client at the metadata it needs to start a sign-in. */
export function mcpChallenge(origin: string, tokenPresented: boolean): string {
	const parameters = [`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`, `scope="${MCP_SCOPES.join(" ")}"`];
	if (tokenPresented) parameters.unshift(`error="invalid_token"`);
	return `Bearer ${parameters.join(", ")}`;
}
