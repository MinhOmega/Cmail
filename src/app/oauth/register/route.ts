import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { registerClient } from "@/lib/oauth/clients";
import { handleOAuthPost, oauthJson, preflight, readOAuthJson } from "@/lib/oauth/http";

/** Dynamic client registration (RFC 7591). Open by design: a client gains nothing until a user approves it. */
export async function POST(request: Request) {
	const env = getEnv();
	return handleOAuthPost(env, request, "register", async () => oauthJson(await registerClient(getDb(env), await readOAuthJson(request)), { status: 201 }));
}

export const OPTIONS = preflight;
