import { and, desc, eq, inArray, isNull, max } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { agentSendApprovals, apiKeys, mcpKeyMailboxes, oauthTokens } from "@/db/schema";
import { parseScopes } from "@/lib/api-keys";
import { ADMIN_API_KEY_SCOPES } from "@/lib/api/scopes";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import type { SessionUser } from "@/lib/auth/types";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { revokeUserGrant } from "@/lib/oauth/grants";
import { recordMcpActivity } from "./activity";
import type { McpConnection } from "./types";

const adminScopes = new Set<string>(ADMIN_API_KEY_SCOPES);
const owned = (userId: string) => and(eq(apiKeys.userId, userId), inArray(apiKeys.kind, ["mcp", "oauth"]));

export async function listMcpConnections(db: AppDatabase, user: SessionUser): Promise<McpConnection[]> {
	const mine = owned(user.id);
	const keys = await db.select({
		id: apiKeys.id, kind: apiKeys.kind, name: apiKeys.name, scopes: apiKeys.scopes,
		createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt,
	}).from(apiKeys).where(mine).orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
	if (!keys.length) return [];

	const [assignments, tokens] = await Promise.all([
		db.select({ keyId: mcpKeyMailboxes.keyId, mailboxId: mcpKeyMailboxes.mailboxId })
			.from(mcpKeyMailboxes).innerJoin(apiKeys, eq(apiKeys.id, mcpKeyMailboxes.keyId)).where(mine),
		// An expired access token can still be refreshed. Ignore exchanged codes and rotated tokens.
		db.select({ id: oauthTokens.grantId, type: oauthTokens.type, expiresAt: max(oauthTokens.expiresAt) })
			.from(oauthTokens).innerJoin(apiKeys, eq(apiKeys.id, oauthTokens.grantId))
			.where(and(mine, isNull(oauthTokens.usedAt))).groupBy(oauthTokens.grantId, oauthTokens.type),
	]);
	const accessible = new Set(assignments.length ? await listAccessibleMailboxIds(db, user) : []);
	const byKey = new Map<string, string[]>();
	for (const { keyId, mailboxId } of assignments) {
		if (!accessible.has(mailboxId)) continue;
		const ids = byKey.get(keyId) ?? [];
		ids.push(mailboxId);
		byKey.set(keyId, ids);
	}
	const expiry = new Map<string, { type: string; date: Date }>();
	for (const { id, type, expiresAt } of tokens) {
		const current = expiry.get(id);
		if (expiresAt && (!current || expiresAt > current.date)) expiry.set(id, { type, date: expiresAt });
	}

	return keys.flatMap(key => {
		const scopes = parseScopes(key.scopes);
		if (scopes.some(scope => adminScopes.has(scope)) && !isPrimaryAdmin(user)) return [];
		const token = expiry.get(key.id);
		const oauth = key.kind === "oauth";
		let status: McpConnection["status"] = "active";
		if (oauth && (!token || token.date.getTime() <= Date.now())) status = "expired";
		else if (token?.type === "code") status = "pending";
		return [{
			id: key.id, name: key.name, source: oauth ? "oauth" : "key", scopes,
			mailboxIds: byKey.get(key.id) ?? [],
			createdAt: key.createdAt.toISOString(), lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
			expiresAt: token?.date.toISOString() ?? null,
			status,
		}];
	});
}

export async function revokeMcpConnection(env: CloudflareEnv, user: SessionUser, id: string, expectedKind?: "mcp" | "oauth") {
	const db = getDb(env);
	const where = and(owned(user.id), eq(apiKeys.id, id), expectedKind ? eq(apiKeys.kind, expectedKind) : undefined);
	const [key] = await db.select({ name: apiKeys.name, kind: apiKeys.kind, scopes: apiKeys.scopes })
		.from(apiKeys).where(where).limit(1);
	if (!key || (parseScopes(key.scopes).some(scope => adminScopes.has(scope)) && !isPrimaryAdmin(user))) return false;
	if (key.kind === "oauth") {
		if (!await revokeUserGrant(env, user.id, id)) return false;
	} else {
		await db.batch([
			db.update(agentSendApprovals).set({ status: "cancelled" })
				.where(and(eq(agentSendApprovals.requestKeyId, id), eq(agentSendApprovals.status, "pending"))),
			db.delete(apiKeys).where(where),
		]);
	}
	await recordMcpActivity(env, user.id, {
		name: key.name, connectionId: id, source: key.kind === "oauth" ? "oauth" : "key",
		tool: "revoke", status: "revoked", durationMs: 0,
	});
	return true;
}
