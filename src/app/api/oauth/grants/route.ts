import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { revokeMcpConnection } from "@/lib/mcp/connections";
import { listConnectedApps } from "@/lib/oauth/grants";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json({ apps: await listConnectedApps(getDb(env), user.id) });
}

export async function DELETE(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const id = new URL(request.url).searchParams.get("id");
	if (!id) return Response.json({ error: "App required" }, { status: 400 });
	if (!await revokeMcpConnection(env, user, id, "oauth")) return Response.json({ error: "App not found" }, { status: 404 });
	return Response.json({ ok: true });
}
