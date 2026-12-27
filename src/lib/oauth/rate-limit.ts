import { allowAgentRequest } from "@/lib/agent/rate-limit";
import { getClientIp } from "@/lib/auth/client-ip";
import { addressKey } from "./address-utils";

export type OAuthBucket = "register" | "token" | "revoke";

/**
 * Registration writes a row for anyone, so it gets the strict limiter (10 a minute); the other endpoints
 * need a client that exists. Without that binding it shares the general one.
 */
export async function allowOAuthRequest(env: CloudflareEnv, request: Request, bucket: OAuthBucket): Promise<boolean> {
	const key = `oauth-${bucket}:${addressKey(getClientIp(request))}`;
	if (bucket !== "register" || !env.DEVICE_LOGIN_RATE_LIMIT) return allowAgentRequest(env, key);
	try {
		return (await env.DEVICE_LOGIN_RATE_LIMIT.limit({ key })).success;
	} catch {
		return false;
	}
}
