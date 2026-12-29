import { and, eq, lt, or, isNull } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { apiKeys, mcpKeyMailboxes, users } from "@/db/schema";
import { parseScopes, verifyApiKey } from "@/lib/api-keys";
import type { SessionUser } from "@/lib/auth/types";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { ADMIN_API_KEY_SCOPES } from "@/lib/api/scopes";
import { publicOrigin } from "@/lib/oauth/origin-utils";
import { isMcpScope } from "@/lib/oauth/scopes";
import { ACCESS_TOKEN_PREFIX, resolveAccessToken } from "@/lib/oauth/tokens";
import type { McpPrincipal } from "./types";

const ADMIN_SCOPES = new Set<string>(ADMIN_API_KEY_SCOPES);

/** A static `ep_` MCP key, or an access token this origin issued to a connected app. */
export async function authenticateMcpRequest(env: CloudflareEnv, request: Request): Promise<McpPrincipal | null> {
	const authorization = request.headers.get("Authorization") ?? "";
	if (!authorization.startsWith("Bearer ")) return null;
	const token = authorization.slice(7).trim();
	if (token.length > 256) return null;
	if (token.startsWith(ACCESS_TOKEN_PREFIX)) return authenticateAccessToken(env, request, token);
	return token.startsWith("ep_") ? authenticateKey(env, token) : null;
}

async function authenticateAccessToken(env: CloudflareEnv, request: Request, token: string): Promise<McpPrincipal | null> {
	const origin = publicOrigin(env, request);
	if (!origin) return null;
	const db = getDb(env);
	const live = await resolveAccessToken(db, origin, token);
	if (!live) return null;
	const scopes = live.scopes.filter(isMcpScope);
	if (!scopes.length) return null;
	const mailboxIds = await readableMailboxIds(db, live.user, live.grant.id);
	await touchKey(db, live.grant.id);
	return { source: "oauth", keyId: live.grant.id, connectionName: live.grant.name, user: live.user, scopes, mailboxIds };
}

async function authenticateKey(env: CloudflareEnv, key: string): Promise<McpPrincipal | null> {
	const db = getDb(env);
	const candidates = await db.select().from(apiKeys).where(and(eq(apiKeys.prefix, key.slice(0, 12)), eq(apiKeys.kind, "mcp")));
	for (const candidate of candidates) {
		if (!verifyApiKey(key, candidate.keyHash)) continue;
		const allScopes = parseScopes(candidate.scopes);
		const isMailKey = allScopes.length > 0 && allScopes.every(isMcpScope);
		const isAdminKey = allScopes.length > 0 && allScopes.every((scope) => ADMIN_SCOPES.has(scope));
		if (!isMailKey && !isAdminKey) return null;
		const [user] = await db.select().from(users).where(eq(users.id, candidate.userId)).limit(1);
		if (!user || user.disabled || user.deletedAt) return null;
		if (isAdminKey && user.role !== "admin") return null;
		const mailboxIds = isMailKey ? await readableMailboxIds(db, user, candidate.id) : [];
		await touchKey(db, candidate.id);
		return { source: "key", keyId: candidate.id, connectionName: candidate.name, user, scopes: allScopes, mailboxIds };
	}
	return null;
}

/** The mailboxes a key or grant was given, minus any its owner can no longer read. */
async function readableMailboxIds(db: AppDatabase, user: SessionUser, keyId: string): Promise<string[]> {
	const allowed = await db.select({ mailboxId: mcpKeyMailboxes.mailboxId }).from(mcpKeyMailboxes).where(eq(mcpKeyMailboxes.keyId, keyId));
	if (!allowed.length) return [];
	const accessible = new Set(await listAccessibleMailboxIds(db, user));
	return allowed.map((row) => row.mailboxId).filter((id) => accessible.has(id));
}

async function touchKey(db: AppDatabase, keyId: string): Promise<void> {
	const stale = new Date(Date.now() - 60_000);
	await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(and(eq(apiKeys.id, keyId), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, stale))));
}
