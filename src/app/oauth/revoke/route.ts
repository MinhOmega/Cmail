import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { OAuthError } from "@/lib/oauth/errors";
import { handleOAuthPost, oauthJson, preflight, readOAuthForm } from "@/lib/oauth/http";
import { authenticateClient, revokeToken } from "@/lib/oauth/tokens";

/** RFC 7009 token revocation. */
export async function POST(request: Request) {
	const env = getEnv();
	return handleOAuthPost(env, request, "revoke", async () => {
		const form = await readOAuthForm(request);
		const db = getDb(env);
		const client = await authenticateClient(db, request, form);
		const token = form.get("token");
		if (!token) throw new OAuthError("invalid_request", "token is required");
		await revokeToken(db, client, token);
		return oauthJson({});
	});
}

export const OPTIONS = preflight;
