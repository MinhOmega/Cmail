import { recordMcpActivity } from "@/lib/mcp/activity";
import { getEnv } from "@/lib/cloudflare";
import { authenticateMcpRequest } from "@/lib/mcp/auth";
import { createCmailMcpHandler } from "@/lib/mcp/server";
import { allowAgentRequest } from "@/lib/agent/rate-limit";
import { mcpChallenge, publicOrigin } from "@/lib/oauth/origin-utils";

async function handle(request: Request) {
	const url = new URL(request.url);
	const origin = request.headers.get("Origin");
	if (origin && origin !== url.origin) return new Response("Invalid origin", { status: 403 });
	const env = getEnv();
	const effectiveOrigin = publicOrigin(env, request);
	if (!effectiveOrigin) return new Response("Invalid host", { status: 403 });
	const principal = await authenticateMcpRequest(env, request);
	if (!principal) return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": mcpChallenge(effectiveOrigin, request.headers.has("Authorization")) } });
	if (!await allowAgentRequest(env, `mcp:${principal.keyId}`)) {
		await recordMcpActivity(env, principal.user.id, {
			connectionId: principal.keyId, name: principal.connectionName ?? "", source: principal.source,
			tool: "mcp", status: "rate_limited", durationMs: 0,
		});
		return new Response("Rate limit exceeded", { status: 429 });
	}
	const handler = createCmailMcpHandler(env, principal, effectiveOrigin, request.headers.get("Authorization") ?? "");
	try { return await handler.fetch(request); }
	finally { await handler.close(); }
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
