import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { OAuthError } from "@/lib/oauth/errors";
import { handleOAuthPost, oauthJson, preflight, readOAuthForm } from "@/lib/oauth/http";
import { authenticateClient, exchangeCode, refreshGrant } from "@/lib/oauth/tokens";

export async function POST(request: Request) {
	const env = getEnv();
	return handleOAuthPost(env, request, "token", async (origin) => {
		const form = await readOAuthForm(request);
		const db = getDb(env);
		const client = await authenticateClient(db, request, form);
		switch (form.get("grant_type")) {
			case "authorization_code": return oauthJson(await exchangeCode(db, origin, client, form));
			case "refresh_token": return oauthJson(await refreshGrant(db, origin, client, form));
			default: throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
		}
	});
}

export const OPTIONS = preflight;
