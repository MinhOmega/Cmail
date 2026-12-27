import { and, desc, eq, gte, inArray, isNull, lt, notInArray, or } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { agentSendApprovals, apiKeys, mcpKeyMailboxes, oauthClients, oauthTokens } from "@/db/schema";
import { parseScopes, scopesToJson } from "@/lib/api-keys";
import { isMissingTableError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { randomSecret, sha256Hex } from "./crypto-utils";
import type { McpScope } from "./scopes";
import type { AuthorizeRequest, ConnectedApp } from "./types";

const CODE_TTL_MS = 60_000;
const DAY_MS = 86_400_000;
/** For clients nobody ever approved (`last_used_at` is set with the first grant). One that had a grant never expires. */
const UNUSED_CLIENT_MS = 7 * DAY_MS;
/** A refresh or a consent may be half written; cleanup leaves anything this recent alone. */
const IN_FLIGHT_MS = 10 * 60_000;
/** D1 allows 100 bound parameters per statement. */
const ID_CHUNK = 50;

/**
 * Records the user's approval and returns it with its one-time code. The grant is an `api_keys` row, so
 * everything that follows a key (mailbox limits, send approvals, audit) works for it. It can never
 * authenticate as a key: `!` is not a bcrypt hash, and lookups use at most 12 characters while this
 * prefix is longer.
 */
export async function createGrant(db: AppDatabase, userId: string, request: AuthorizeRequest, scopes: McpScope[], mailboxIds: string[]): Promise<{ grantId: string; code: string }> {
	const { client } = request;
	const now = new Date();
	const grantId = newId("key");
	const code = randomSecret("cmo_ac_");
	const mailboxRows = mailboxIds.map((mailboxId) => ({ keyId: grantId, mailboxId }));
	const statements = [
		db.update(oauthClients).set({ lastUsedAt: now }).where(eq(oauthClients.clientId, client.clientId)),
		db.insert(apiKeys).values({ id: grantId, kind: "oauth", userId, name: client.name, prefix: `oauth:${grantId}`, keyHash: "!", scopes: scopesToJson(scopes), mailboxScopeEnabled: true, createdAt: now }),
		...chunk(mailboxRows).map((rows) => db.insert(mcpKeyMailboxes).values(rows)),
		db.insert(oauthTokens).values({
			id: newId("oat"),
			grantId,
			clientId: client.clientId,
			type: "code",
			tokenHash: await sha256Hex(code),
			codeChallenge: request.codeChallenge,
			redirectUri: request.redirectUri,
			resource: request.resource,
			scopes: scopesToJson(scopes),
			expiresAt: new Date(now.getTime() + CODE_TTL_MS),
			createdAt: now,
		}),
	];
	await db.batch(statements as never);
	return { grantId, code };
}

function chunk<T>(items: T[]): T[][] {
	return Array.from({ length: Math.ceil(items.length / ID_CHUNK) }, (_, index) => items.slice(index * ID_CHUNK, (index + 1) * ID_CHUNK));
}

/** Deletes grants with their tokens (by cascade) and withdraws the send requests they still had open. */
export async function revokeGrants(db: AppDatabase, grantIds: string[]): Promise<void> {
	for (const ids of chunk(grantIds)) {
		await db.update(agentSendApprovals).set({ status: "cancelled" }).where(and(inArray(agentSendApprovals.requestKeyId, ids), eq(agentSendApprovals.status, "pending")));
		await db.delete(apiKeys).where(and(inArray(apiKeys.id, ids), eq(apiKeys.kind, "oauth")));
	}
}

async function userGrantIds(db: AppDatabase, userId: string, grantId?: string): Promise<string[]> {
	const rows = await db.select({ id: apiKeys.id }).from(apiKeys).where(and(eq(apiKeys.userId, userId), eq(apiKeys.kind, "oauth"), grantId ? eq(apiKeys.id, grantId) : undefined));
	return rows.map((row) => row.id);
}

/** Returns whether the user had such a grant. */
export async function revokeUserGrant(env: CloudflareEnv, userId: string, grantId: string): Promise<boolean> {
	const db = getDb(env);
	const ids = await userGrantIds(db, userId, grantId);
	await revokeGrants(db, ids);
	return ids.length > 0;
}

export async function revokeAllUserGrants(env: CloudflareEnv, userId: string): Promise<void> {
	const db = getDb(env);
	await revokeGrants(db, await userGrantIds(db, userId));
}

export async function listConnectedApps(db: AppDatabase, userId: string): Promise<ConnectedApp[]> {
	const mine = and(eq(apiKeys.userId, userId), eq(apiKeys.kind, "oauth"));
	const [grants, mailboxes] = await Promise.all([
		db.select({ id: apiKeys.id, name: apiKeys.name, scopes: apiKeys.scopes, createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt }).from(apiKeys).where(mine).orderBy(desc(apiKeys.createdAt)),
		db.select({ keyId: mcpKeyMailboxes.keyId, mailboxId: mcpKeyMailboxes.mailboxId }).from(mcpKeyMailboxes).innerJoin(apiKeys, eq(apiKeys.id, mcpKeyMailboxes.keyId)).where(mine),
	]);
	return grants.map((grant) => ({ ...grant, scopes: parseScopes(grant.scopes), mailboxIds: mailboxes.filter((row) => row.keyId === grant.id).map((row) => row.mailboxId) }));
}

/**
 * Cron cleanup: tokens a day past expiry (until then a used one still exposes a replay), grants
 * nothing can use any more, and clients nobody ever approved.
 */
export async function pruneOAuth(env: CloudflareEnv, now = new Date()): Promise<void> {
	const db = getDb(env);
	try {
		await db.delete(oauthTokens).where(lt(oauthTokens.expiresAt, new Date(now.getTime() - DAY_MS)));
		const inFlight = new Date(now.getTime() - IN_FLIGHT_MS);
		const live = db.select({ id: oauthTokens.grantId }).from(oauthTokens).where(and(or(isNull(oauthTokens.usedAt), gte(oauthTokens.usedAt, inFlight)), inArray(oauthTokens.type, ["code", "refresh"])));
		const dead = await db.select({ id: apiKeys.id }).from(apiKeys).where(and(eq(apiKeys.kind, "oauth"), lt(apiKeys.createdAt, inFlight), notInArray(apiKeys.id, live))).limit(500);
		await revokeGrants(db, dead.map((row) => row.id));
		await db.delete(oauthClients).where(and(isNull(oauthClients.lastUsedAt), lt(oauthClients.createdAt, new Date(now.getTime() - UNUSED_CLIENT_MS))));
	} catch (error) {
		// Migration 0080 may still be pending.
		if (!isMissingTableError(error)) throw error;
	}
}
