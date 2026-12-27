import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { agentDraftMetadata, messageAttachments, messages, outboundJobs } from "@/db/schema";
import { assessAttachmentRisk } from "@/lib/email/attachment-risk";
import { getLatestEmailContent, htmlToReadableText, MAX_READABLE_HTML } from "@/lib/email/reply-content-utils";
import { chunk, listAllowedMailboxes } from "./context";
import { labelIdsOf, listCustomLabels } from "./labels";
import { clip, tidyText } from "./serialize-utils";
import type { AttachmentSummary, MessageSummary, SummaryRow } from "./serialize-types";
import type { MailToolContext, MessageRow } from "./types";

/** Columns of `SummaryRow`: everything a list shows, without the bodies. */
export const summaryColumns = {
	id: messages.id, mailboxId: messages.mailboxId, userId: messages.userId, direction: messages.direction,
	fromAddr: messages.fromAddr, toAddr: messages.toAddr, ccAddr: messages.ccAddr, subject: messages.subject,
	snippet: messages.snippet, status: messages.status, read: messages.read, starred: messages.starred,
	folderId: messages.folderId, threadId: messages.threadId, snoozedUntil: messages.snoozedUntil, createdAt: messages.createdAt,
};

/** A message without a stored thread is a thread of its own, named by its id. */
export const threadIdOf = (row: Pick<MessageRow, "id" | "threadId">) => row.threadId ?? row.id;

const PAGE_BY_STATUS: Record<string, string> = { draft: "drafts", queued: "scheduled", archived: "archived", spam: "spam", trash: "trash", received: "inbox" };

/** Where the user opens this message in Cmail. */
export function messageUrl(baseUrl: string, row: Pick<MessageRow, "id" | "status" | "folderId">): string {
	const page = row.status === "received" && row.folderId ? `folders/${encodeURIComponent(row.folderId)}` : PAGE_BY_STATUS[row.status] ?? "sent";
	return new URL(`/${page}/${encodeURIComponent(row.id)}`, baseUrl).toString();
}

/** Rows as the model sees them, in the order given. Looks up labels, attachments, draft revisions and send times in bulk. */
export async function summarize(context: MailToolContext, rows: SummaryRow[]): Promise<MessageSummary[]> {
	if (!rows.length) return [];
	const db = getDb(context.env);
	const addresses = new Map((await listAllowedMailboxes(context)).map((mailbox) => [mailbox.id, mailbox.address]));
	const labelled = [...new Set(rows.filter((row) => row.folderId && row.mailboxId).map((row) => row.mailboxId!))];
	const idsWhere = (status: string) => rows.filter((row) => row.status === status).map((row) => row.id);
	const [labels, withFiles, revisions, schedules] = await Promise.all([
		listCustomLabels(context, labelled),
		Promise.all(chunk(rows.map((row) => row.id)).map((ids) => db
			.selectDistinct({ id: messageAttachments.messageId })
			.from(messageAttachments)
			.where(and(inArray(messageAttachments.messageId, ids), eq(messageAttachments.disposition, "attachment"), isNull(messageAttachments.trashedAt))))),
		Promise.all(chunk(idsWhere("draft")).map((ids) => db
			.select({ id: agentDraftMetadata.draftId, revision: agentDraftMetadata.revision, scheduledAt: agentDraftMetadata.scheduledAt })
			.from(agentDraftMetadata)
			.where(inArray(agentDraftMetadata.draftId, ids)))),
		Promise.all(chunk(idsWhere("queued")).map((ids) => db
			.select({ id: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt })
			.from(outboundJobs)
			.where(and(inArray(outboundJobs.messageId, ids), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt))))),
	]);
	const labelNames = new Map(labels.map((label) => [label.id, label.name]));
	const files = new Set(withFiles.flat().map((row) => row.id));
	const drafts = new Map(revisions.flat().map((row) => [row.id, row]));
	const sendTimes = new Map(schedules.flat().map((row) => [row.id, row.scheduledAt]));
	const now = Date.now();
	return rows.map((row) => {
		const label = row.status === "received" && row.folderId ? labelNames.get(row.folderId) : undefined;
		const scheduledAt = sendTimes.get(row.id) ?? drafts.get(row.id)?.scheduledAt;
		const snippet = row.snippet?.replace(/\s+/g, " ").trim();
		return {
			message_id: row.id,
			thread_id: threadIdOf(row),
			mailbox: addresses.get(row.mailboxId ?? "") ?? "",
			from: clip(row.fromAddr, 300),
			to: clip(row.toAddr, 300),
			...(row.ccAddr ? { cc: clip(row.ccAddr, 300) } : {}),
			subject: clip(row.subject ?? "", 300),
			...(snippet ? { snippet: clip(snippet, 200) } : {}),
			date: row.createdAt.toISOString(),
			status: row.status,
			unread: !row.read,
			label_ids: labelIdsOf(row),
			...(label ? { label } : {}),
			has_attachments: files.has(row.id),
			...(row.snoozedUntil && row.snoozedUntil.getTime() > now ? { snoozed_until: row.snoozedUntil.toISOString() } : {}),
			...(scheduledAt ? { scheduled_at: scheduledAt.toISOString() } : {}),
			...(drafts.has(row.id) ? { revision: drafts.get(row.id)!.revision } : {}),
			url: messageUrl(context.baseUrl, row),
		};
	});
}

/** Readable text of a message. Mail with only an HTML part is converted; `cut` when that part is too long to convert whole. */
export function bodyText(row: Pick<MessageRow, "textBody" | "htmlBody">): { text: string; cut: boolean } {
	if (row.textBody?.trim()) return { text: tidyText(row.textBody), cut: false };
	return { text: tidyText(htmlToReadableText(row.htmlBody)), cut: (row.htmlBody?.length ?? 0) > MAX_READABLE_HTML };
}

/** The part of a conversation message its author wrote, without the earlier mail quoted below it. */
export function newText(text: string): { text: string; quotedRemoved: boolean } {
	const latest = getLatestEmailContent(text);
	return latest && latest.length < text.length ? { text: latest, quotedRemoved: true } : { text, quotedRemoved: false };
}

/** Attachments per message, by name and size only. The risk is judged by name; read_attachment also looks inside archives. */
export async function listAttachments(context: MailToolContext, messageIds: string[]): Promise<Map<string, AttachmentSummary[]>> {
	const db = getDb(context.env);
	const groups = await Promise.all(chunk(messageIds).map((ids) => db
		.select({
			id: messageAttachments.id, messageId: messageAttachments.messageId, filename: messageAttachments.filename,
			contentType: messageAttachments.contentType, size: messageAttachments.size, disposition: messageAttachments.disposition,
		})
		.from(messageAttachments)
		.where(and(inArray(messageAttachments.messageId, ids), isNull(messageAttachments.trashedAt)))
		.orderBy(messageAttachments.createdAt, messageAttachments.id)));
	const result = new Map<string, AttachmentSummary[]>();
	for (const row of groups.flat()) {
		const risk = assessAttachmentRisk({ filename: row.filename, type: row.contentType });
		const list = result.get(row.messageId) ?? [];
		list.push({
			attachment_id: row.id,
			filename: clip(row.filename, 300),
			content_type: clip(row.contentType, 100),
			size: row.size,
			...(row.disposition === "inline" ? { inline: true as const } : {}),
			...(risk.level === "ok" ? {} : { risk: `${risk.level}: ${risk.reasons.join(" ")}` }),
		});
		result.set(row.messageId, list);
	}
	return result;
}
