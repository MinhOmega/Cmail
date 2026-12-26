import { cookies } from "next/headers";
import { SESSION_COOKIE, getUserFromSession } from "@/lib/auth/session";
import { isSameOriginRequest } from "./origin";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function getBearerToken(request?: Request): string | undefined {
	const authorization = request?.headers.get("Authorization");
	if (!authorization?.startsWith("Bearer ")) return undefined;
	const token = authorization.slice(7).trim();
	return token || undefined;
}

export async function getCurrentUser(env: CloudflareEnv, request?: Request) {
	const bearerToken = getBearerToken(request);
	if (bearerToken) return getUserFromSession(env, bearerToken);

	// A cookie may accompany a form post from a sibling domain. Require proof of same origin
	// for writes here, after handling clients that explicitly supplied a bearer token.
	if (request && MUTATING_METHODS.has(request.method.toUpperCase()) && !isSameOriginRequest(request)) return null;

	const jar = await cookies();
	const token = jar.get(SESSION_COOKIE)?.value;
	return getUserFromSession(env, token);
}

export async function requireUser(env: CloudflareEnv, request?: Request) {
	const user = await getCurrentUser(env, request);
	if (!user) throw new Error("Unauthorized");
	return user;
}
