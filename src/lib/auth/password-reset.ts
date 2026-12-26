import { and, eq, gt, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { passwordResetTokens, users } from "@/db/schema";
import { newId } from "@/lib/ids";
import { hashPassword } from "@/lib/auth/password";
import { deleteUserSessions, hashSessionToken } from "@/lib/auth/session";
import { getBranding } from "@/lib/branding/service";
import { sendSystemEmail } from "@/lib/email/system-mail";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { getClientIp } from "@/lib/auth/client-ip";
import { buildPasswordResetEmail } from "@/lib/auth/password-reset-utils";
import type { Translator } from "@/lib/i18n/utils";

const TOKEN_MINUTES = 30;
const INVALID_LINK = "This reset link is invalid or has expired. Request a new one.";

/**
 * Mail a reset link to the account's recovery address. Silent about whether
 * the account exists or has one: the caller always answers the same way, so
 * the form cannot be used to probe for addresses.
 */
export async function requestPasswordReset(env: CloudflareEnv, email: string, origin: string, t: Translator): Promise<void> {
	const db = getDb(env);
	const [user] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase())).limit(1);
	if (!user || user.disabled || user.deletedAt || !user.resetEmail) return;

	const token = newId("prt");
	await db.insert(passwordResetTokens).values({
		id: newId(),
		userId: user.id,
		tokenHash: await hashSessionToken(token),
		expiresAt: new Date(Date.now() + TOKEN_MINUTES * 60 * 1000),
	});

	const link = `${origin}/reset-password?token=${encodeURIComponent(token)}`;
	const { appName } = await getBranding(env);
	const sent = await sendSystemEmail(env, {
		to: user.resetEmail,
		...buildPasswordResetEmail(t, { email: user.email, appName, link, minutes: TOKEN_MINUTES }),
	});
	if (!sent) console.warn("Password reset requested but no domain can send mail; link not delivered");
}

/** Redeem a link: sets the password, burns the token, and signs the user out everywhere. */
export async function completePasswordReset(
	env: CloudflareEnv,
	token: string,
	newPassword: string,
	request: Request,
): Promise<{ ok: true } | { ok: false; error: string }> {
	const db = getDb(env);
	const [row] = await db
		.select({ id: passwordResetTokens.id, userId: passwordResetTokens.userId, passwordHash: users.passwordHash, totpEnabled: users.totpEnabled })
		.from(passwordResetTokens)
		.innerJoin(users, eq(users.id, passwordResetTokens.userId))
		.where(
			and(
				eq(users.disabled, false),
				isNull(users.deletedAt),
				eq(passwordResetTokens.tokenHash, await hashSessionToken(token)),
				gt(passwordResetTokens.expiresAt, new Date()),
				isNull(passwordResetTokens.usedAt),
			),
		)
		.limit(1);
	if (!row) return { ok: false, error: INVALID_LINK };

	// Claim the link before changing credentials. Only one concurrent request can redeem it.
	const [consumed] = await db
		.update(passwordResetTokens)
		.set({ usedAt: new Date() })
		.where(and(eq(passwordResetTokens.id, row.id), isNull(passwordResetTokens.usedAt), gt(passwordResetTokens.expiresAt, new Date())))
		.returning({ id: passwordResetTokens.id });
	if (!consumed) return { ok: false, error: INVALID_LINK };
	const [updated] = await db
		.update(users)
		.set({ passwordHash: hashPassword(newPassword) })
		.where(and(
			eq(users.id, row.userId),
			eq(users.passwordHash, row.passwordHash),
			eq(users.totpEnabled, row.totpEnabled),
			eq(users.disabled, false),
			isNull(users.deletedAt),
		))
		.returning({ id: users.id });
	if (!updated) return { ok: false, error: INVALID_LINK };
	await deleteUserSessions(env, row.userId);
	await createAuditLog(env, {
		actorUserId: row.userId,
		targetUserId: row.userId,
		action: "auth.password_reset",
		metadata: { ipAddress: getClientIp(request) ?? "unknown" },
	});
	return { ok: true };
}
