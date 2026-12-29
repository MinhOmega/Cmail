import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { requireSessionUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { recentMcpActivity } from "@/lib/mcp/activity";
import { listMcpConnections, revokeMcpConnection } from "@/lib/mcp/connections";

export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const [connections, activity] = await Promise.all([listMcpConnections(db, user), recentMcpActivity(db, user.id)]);
	return NextResponse.json({ connections, activity }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function DELETE(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const id = new URL(request.url).searchParams.get("id");
	if (!id) return NextResponse.json({ error: "Connection required" }, { status: 400 });
	if (!await revokeMcpConnection(env, user, id)) return NextResponse.json({ error: "Connection not found" }, { status: 404 });
	return NextResponse.json({ ok: true });
}
