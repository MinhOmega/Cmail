import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLogs, messages } from "@/db/schema";
import { sha256Hex } from "@/lib/aws/sigv4";
import { isDatabaseError, isUniqueConstraintError } from "@/lib/database-errors";
import { joinEmailAddressList } from "@/lib/email/address";
import { getScheduledTime } from "@/lib/email/scheduled";
import { sendEmail, type SendEmailInput } from "@/lib/email/send";
import type { DeliveryRecord, DeliveryResult } from "./compose-types";
import { MailToolError } from "./define";
import { toolErrorMessage } from "./register";
import type { MailToolContext } from "./types";

/** The provider may have accepted the message although the call failed, so nobody may assume either. */
export class DeliveryUnknownError extends MailToolError {}

export type DeliveryAttempt = { messageId: string; scheduledAt?: string };

/** A lost connection or an error on the provider's side says nothing about whether it took the message. */
const UNCLEAR_ERROR = /time[d ]?\s?out|network|fetch failed|abort|connection|socket|ECONN|EPIPE|internal ?(?:server ?)?(?:error|failure)|unexpected|unavailable|bad gateway|\(5\d\d\)|\b50[0-4]\b/i;

function isUnclear(error: unknown): boolean {
	if (isDatabaseError(error)) return true;
	for (let current = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth++) {
		if (UNCLEAR_ERROR.test(current.message) || Number((current as { status?: unknown }).status) >= 500) return true;
	}
	return false;
}

/** Another delivery of the same draft holds the claim, so whether it went out is not this call's to say. */
function isDeliveredElsewhere(error: unknown): boolean {
	return isUniqueConstraintError(error) || (error instanceof Error && /delivery (?:of this draft is |already )in progress/i.test(error.message));
}

/**
 * Runs a delivery and, when it throws, judges from the stored copies whether the message went out:
 * `sendEmail` also fails after the provider accepted, when a later write does. "Not sent" is said
 * only when nothing was attempted or the provider refused; every doubt is reported as unknown.
 */
export async function attemptDelivery(
	context: MailToolContext,
	expected: { mailboxId: string; to: string[]; subject: string },
	deliver: () => Promise<DeliveryAttempt>,
): Promise<DeliveryAttempt> {
	const db = getDb(context.env);
	const started = new Date(Math.floor(Date.now() / 1000) * 1000);
	try {
		return await deliver();
	} catch (error) {
		const reason = isDatabaseError(error) ? "a database error" : error instanceof Error && error.cause ? "the call to the mail service failed" : toolErrorMessage(error).replace(/^Delivery outcome needs review: /, "").replace(/\.$/, "");
		const unknown = (copyId?: string) => new DeliveryUnknownError(`It is not known whether the message was delivered (${reason}). Do NOT send it again, neither with a new idempotency_key nor as a new draft. Check the Sent folder${copyId ? ` (copy ${copyId}, which may be marked as failed)` : ""} and tell the user.`);
		if (isDeliveredElsewhere(error)) throw unknown();
		const copies = await db.select({ id: messages.id, status: messages.status, providerMessageId: messages.providerMessageId }).from(messages).where(and(
			eq(messages.userId, context.principal.user.id), eq(messages.mailboxId, expected.mailboxId), eq(messages.direction, "outbound"), inArray(messages.status, ["queued", "failed", "sent"]),
			eq(messages.toAddr, joinEmailAddressList(expected.to)), eq(messages.subject, expected.subject), gte(messages.createdAt, started),
		)).orderBy(desc(messages.createdAt)).limit(5).catch(() => null);
		if (!copies) throw unknown();
		const [copy] = copies;
		if (!copy) throw new MailToolError(`The message was NOT sent: ${reason}. Correct the cause or ask the user before trying again.`);
		const accepted = copies.some((item) => item.status === "sent" || item.providerMessageId);
		if (copies.length === 1 && accepted) {
			console.error("Message was sent, but a later step failed", error);
			await db.update(messages).set({ status: "sent" }).where(eq(messages.id, copy.id)).catch((cause: unknown) => console.error("Sent message kept its failed status", cause));
			return { messageId: copy.id };
		}
		const waiting = copies.some((item) => item.status === "queued");
		if (copies.length === 1 && waiting) {
			// The five-minute sweep delivers a scheduled job even if its queue message was lost.
			const scheduledAt = await getScheduledTime(db, copy.id).catch(() => null);
			if (scheduledAt) return { messageId: copy.id, scheduledAt: scheduledAt.toISOString() };
		}
		if (accepted || waiting || isUnclear(error)) throw unknown(copy.id);
		throw new MailToolError(`The message was NOT sent: ${reason}. An unsent copy marked as failed is in Sent (${copy.id}). Correct the cause or ask the user before trying again.`);
	}
}

/** What became of a message an earlier call sent or scheduled, for a repeated call that must not send again. */
export async function reportEarlier(context: MailToolContext, result: DeliveryResult): Promise<DeliveryResult> {
	const db = getDb(context.env);
	const earlier = { ...result, scheduled_at: undefined };
	const id = earlier.message_id;
	const url = (folder: string) => new URL(`/${folder}/${encodeURIComponent(id)}`, context.baseUrl).toString();
	const [row] = await db.select({ status: messages.status, providerMessageId: messages.providerMessageId }).from(messages).where(eq(messages.id, id)).limit(1);
	if (row?.status === "sent" || row?.providerMessageId || (!row && earlier.status === "sent")) {
		return { ...earlier, status: "already_sent", url: url("sent"), note: "An earlier call already sent this message; it was not sent again." };
	}
	if (row?.status === "queued") {
		const scheduledAt = await getScheduledTime(db, id);
		return { ...earlier, status: "scheduled", url: url("scheduled"), ...(scheduledAt ? { scheduled_at: scheduledAt.toISOString() } : {}), note: "An earlier call already scheduled this message. It has not gone out yet and was not scheduled again." };
	}
	if (row?.status === "draft") {
		return { ...earlier, status: "cancelled", draft_id: id, url: url("drafts"), note: `The scheduled delivery was cancelled and nothing was sent. The message is now draft ${id}; if the user wants it sent after all, call send_draft with that id.` };
	}
	if (!row || row.status === "trash") {
		return { ...earlier, status: "cancelled", note: "The scheduled delivery was cancelled and the message was then deleted. Nothing was sent. Send it as a new message if the user wants that." };
	}
	return { ...earlier, status: "failed", note: "An earlier call handed this message over, but its delivery failed. It was not sent again. Tell the user, and send it as a new message only if they ask for it." };
}

export function sendOutgoing(context: MailToolContext, input: Omit<SendEmailInput, "userId" | "publicOrigin" | "to"> & { to: string[] }): Promise<DeliveryAttempt> {
	return attemptDelivery(context, input, async () => {
		const result = await sendEmail(context.env, { ...input, userId: context.principal.user.id, publicOrigin: context.baseUrl });
		return { messageId: result.messageId, scheduledAt: result.scheduledAt };
	});
}

const parseRecord = (value: string | null) => JSON.parse(value ?? "{}") as DeliveryRecord;

/**
 * Lets one key deliver one message. The claim is an audit row whose primary key is derived from the
 * user and the key, so a concurrent or repeated call finds it on every database. A delivery known to
 * have failed can be claimed again; one whose outcome is unknown cannot.
 */
export async function deliverOnce(context: MailToolContext, key: string, request: unknown, deliver: () => Promise<DeliveryResult>): Promise<DeliveryResult> {
	const db = getDb(context.env);
	const id = `mcp_${await sha256Hex(`${context.principal.user.id}\n${key}`)}`;
	const requestHash = await sha256Hex(JSON.stringify(request));
	const claim = JSON.stringify({ state: "sending", request: requestHash } satisfies DeliveryRecord);
	try {
		// The key violation itself decides: MySQL's "do nothing" form cannot tell two concurrent inserts apart.
		await db.insert(auditLogs).values({ id, actorUserId: context.principal.user.id, action: "mcp.send", metadata: claim });
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		const [row] = await db.select({ metadata: auditLogs.metadata }).from(auditLogs).where(eq(auditLogs.id, id)).limit(1);
		const record = parseRecord(row?.metadata ?? null);
		if (record.state !== "failed" && record.request !== requestHash) throw new MailToolError("This idempotency_key was already used for a different message. Nothing was sent. Use a new key for a new message.");
		if (record.state === "sent" && record.result) return reportEarlier(context, record.result);
		const again = record.state === "failed" && row
			? await db.update(auditLogs).set({ metadata: claim }).where(and(eq(auditLogs.id, id), eq(auditLogs.metadata, row.metadata!))).returning({ id: auditLogs.id })
			: [];
		if (!again.length) throw new MailToolError("This message is already being sent by another call, or an earlier attempt ended without a known outcome. It was not sent again. Check the Sent folder and tell the user before doing anything else.");
	}
	const finish = async (record: DeliveryRecord, messageId?: string) => {
		// The delivery outcome stands whether or not it could be recorded.
		await db.update(auditLogs).set({ metadata: JSON.stringify(record), ...(messageId ? { messageId } : {}) }).where(eq(auditLogs.id, id))
			.catch((error: unknown) => console.error("Delivery record was not saved", error));
	};
	try {
		const result = await deliver();
		await finish({ state: "sent", request: requestHash, result }, result.message_id);
		return result;
	} catch (error) {
		await finish({ state: error instanceof DeliveryUnknownError ? "unknown" : "failed", request: requestHash });
		throw error;
	}
}
