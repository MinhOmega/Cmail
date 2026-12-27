import { and, eq, gt, isNull, ne } from "drizzle-orm";
import { revokeAllDeviceKeys } from "@/lib/auth/device-keys";
import { revokeAllUserGrants } from "@/lib/oauth/grants";
import { newId } from "@/lib/ids";
import { getDb } from "@/db";
import { loginChallenges, passwordResetTokens, sessions, users } from "@/db/schema";

export const SESSION_COOKIE = "ep_session";
const SESSION_DAYS = 30;

export function generateSessionToken(): string {
	return newId("sess");
}

export async function hashSessionToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export async function createSession(env: CloudflareEnv, userId: string): Promise<string> {
	const db = getDb(env);
	const token = generateSessionToken();
	const tokenHash = await hashSessionToken(token);
	const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);

	await db.insert(sessions).values({
		id: newId(),
		userId,
		tokenHash,
		expiresAt,
	});
	await db.update(users).set({ lastSignInAt: new Date() }).where(eq(users.id, userId));

	return token;
}

export async function getUserFromSession(
	env: CloudflareEnv,
	token: string | undefined,
): Promise<typeof users.$inferSelect | null> {
	const session = await getSessionFromToken(env, token);
	if (!session) return null;
	const db = getDb(env);
	const [user] = await db.select().from(users).where(eq(users.id, session.userId)).limit(1);
	return user?.deletedAt || user?.disabled ? null : user ?? null;
}

export async function getSessionFromToken(
	env: CloudflareEnv,
	token: string | undefined,
): Promise<typeof sessions.$inferSelect | null> {
	if (!token) return null;
	const db = getDb(env);
	const tokenHash = await hashSessionToken(token);
	const [session] = await db
		.select()
		.from(sessions)
		.where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())))
		.limit(1);
	return session ?? null;
}

export async function deleteSession(env: CloudflareEnv, token: string): Promise<void> {
	const db = getDb(env);
	const tokenHash = await hashSessionToken(token);
	await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

/**
 * Password changes, resets and MFA enrollment invalidate pending logins, unused
 * reset links, device keys and connected apps along with all sessions except `keepToken`.
 */
export async function deleteUserSessions(env: CloudflareEnv, userId: string, keepToken?: string): Promise<void> {
	const db = getDb(env);
	await db.batch([
		db.delete(loginChallenges).where(eq(loginChallenges.userId, userId)),
		db.update(passwordResetTokens).set({ usedAt: new Date() }).where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt))),
	]);
	const kept = keepToken ? ne(sessions.tokenHash, await hashSessionToken(keepToken)) : undefined;
	// Sessions go first: a consent finishing right now re-checks its session after writing its grant, so
	// whichever comes last removes the grant.
	await db.delete(sessions).where(and(eq(sessions.userId, userId), kept));
	await revokeAllDeviceKeys(env, userId);
	await revokeAllUserGrants(env, userId);
}

/** The session token a request carries, from the Bearer header or the cookie. */
export function getSessionTokenFromRequestHeaders(request: Request): string | undefined {
	const authorization = request.headers.get("Authorization");
	if (authorization?.startsWith("Bearer ")) return authorization.slice(7).trim() || undefined;
	const cookie = request.headers.get("Cookie") ?? "";
	const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
	if (!match) return undefined;
	try {
		return decodeURIComponent(match[1]);
	} catch {
		return undefined;
	}
}
