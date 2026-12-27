import { readRawBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { isMissingTableError } from "@/lib/database-errors";
import { OAuthError } from "./errors";
import { publicOrigin } from "./origin-utils";
import { allowOAuthRequest, type OAuthBucket } from "./rate-limit";

const MAX_BODY_BYTES = 32 * 1024;

/** These endpoints authenticate nobody by cookie, so any page may call them, never with credentials. */
const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
	"Access-Control-Max-Age": "86400",
};

export function preflight(): Response {
	return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function oauthJson(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
	return Response.json(body, { status: init.status, headers: { ...CORS_HEADERS, "Cache-Control": "no-store", ...init.headers } });
}

/** Answers a public metadata request for the origin it was made to. */
export function metadataResponse(env: CloudflareEnv, request: Request, build: (origin: string) => unknown): Response {
	const origin = publicOrigin(env, request);
	return origin ? oauthJson(build(origin), { headers: { "Cache-Control": "public, max-age=300", Vary: "Host, X-Forwarded-Host" } }) : invalidHost();
}

function invalidHost(): Response {
	return new Response("Invalid host", { status: 403, headers: CORS_HEADERS });
}

/** Host check, per-address rate limit and RFC 6749 error bodies shared by the POST endpoints. */
export async function handleOAuthPost(env: CloudflareEnv, request: Request, bucket: OAuthBucket, run: (origin: string) => Promise<Response>): Promise<Response> {
	const origin = publicOrigin(env, request);
	if (!origin) return invalidHost();
	if (!await allowOAuthRequest(env, request, bucket)) return oauthJson({ error: "temporarily_unavailable", error_description: "Too many requests" }, { status: 429, headers: { "Retry-After": "60" } });
	try {
		return await run(origin);
	} catch (error) {
		if (error instanceof RequestBodyTooLargeError) return oauthJson({ error: "invalid_request", error_description: "The request is too large" }, { status: 413 });
		// Migration 0080 may still be pending.
		if (isMissingTableError(error)) return oauthJson({ error: "temporarily_unavailable", error_description: "The database is not migrated yet" }, { status: 503 });
		if (!(error instanceof OAuthError)) throw error;
		const challenge = error.status === 401 && /^basic /i.test(request.headers.get("Authorization") ?? "") ? { "WWW-Authenticate": 'Basic realm="oauth"' } : undefined;
		return oauthJson({ error: error.code, error_description: error.message }, { status: error.status, headers: challenge });
	}
}

export async function readOAuthForm(request: Request): Promise<URLSearchParams> {
	if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(request.headers.get("Content-Type") ?? "")) throw new OAuthError("invalid_request", "Send application/x-www-form-urlencoded");
	const form = new URLSearchParams(new TextDecoder().decode(await readRawBody(request, MAX_BODY_BYTES)));
	// `resource` alone may be repeated (RFC 8707).
	for (const name of new Set(form.keys())) if (name !== "resource" && form.getAll(name).length > 1) throw new OAuthError("invalid_request", `${name} is repeated`);
	return form;
}

export async function readOAuthJson(request: Request): Promise<unknown> {
	const body = await readRawBody(request, MAX_BODY_BYTES);
	try {
		return JSON.parse(new TextDecoder().decode(body));
	} catch {
		throw new OAuthError("invalid_client_metadata", "The body is not valid JSON");
	}
}
