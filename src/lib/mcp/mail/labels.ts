import { asc } from "drizzle-orm";
import { getDb } from "@/db";
import { folders } from "@/db/schema";
import { inIds } from "./context";
import { MailToolError } from "./define";
import type { MailLabel, MailToolContext, MessageRow, SystemLabelId } from "./types";

/**
 * Gmail-style labels over Cmail's model. System labels are states of a message (`status`, `read`,
 * `starred`); a custom label is a folder. Folders are exclusive: a message has at most one.
 */
export const SYSTEM_LABELS: Record<SystemLabelId, string> = {
	INBOX: "Inbox", UNREAD: "Unread", STARRED: "Starred", SENT: "Sent", DRAFT: "Drafts",
	SCHEDULED: "Scheduled", ARCHIVE: "Archive", SPAM: "Spam", TRASH: "Trash",
};

export function isSystemLabel(value: string): value is SystemLabelId {
	return Object.hasOwn(SYSTEM_LABELS, value);
}

/** The system label a user or model means by a name such as "inbox", "Archived" or "DRAFTS". */
export function systemLabelFrom(value: string): SystemLabelId | null {
	const name = value.trim().toUpperCase();
	if (isSystemLabel(name)) return name;
	const aliases: Record<string, SystemLabelId> = { DRAFTS: "DRAFT", ARCHIVED: "ARCHIVE", BIN: "TRASH", JUNK: "SPAM" };
	return aliases[name] ?? null;
}

export function labelIdsOf(row: Pick<MessageRow, "status" | "read" | "starred" | "folderId">): string[] {
	const labels: string[] = [];
	if (row.status === "received") labels.push(row.folderId ?? "INBOX");
	else if (row.status === "sent") labels.push("SENT");
	else if (row.status === "draft") labels.push("DRAFT");
	else if (row.status === "queued") labels.push("SCHEDULED");
	else if (row.status === "archived") labels.push("ARCHIVE");
	else if (row.status === "spam") labels.push("SPAM");
	else if (row.status === "trash") labels.push("TRASH");
	if (!row.read) labels.push("UNREAD");
	if (row.starred) labels.push("STARRED");
	return labels;
}

export async function listCustomLabels(context: MailToolContext, mailboxIds: string[]): Promise<MailLabel[]> {
	if (!mailboxIds.length) return [];
	return getDb(context.env)
		.select({ id: folders.id, name: folders.name, color: folders.color, mailboxId: folders.mailboxId })
		.from(folders)
		.where(inIds(folders.mailboxId, mailboxIds))
		.orderBy(asc(folders.name));
}

/** Custom label by id or by name (case-insensitive) within one mailbox. */
export function findCustomLabel(labels: MailLabel[], reference: string, mailboxId: string): MailLabel {
	const own = labels.filter((label) => label.mailboxId === mailboxId);
	const name = reference.trim().toLowerCase();
	const match = own.find((label) => label.id === reference) ?? own.find((label) => label.name.toLowerCase() === name);
	if (!match) throw new MailToolError(`Label "${reference}" does not exist in this mailbox. Existing labels: ${own.map((label) => label.name).join(", ") || "none"}. Use create_label to add it.`);
	return match;
}

export function labelUrl(baseUrl: string, label: Pick<MailLabel, "id">): string {
	return new URL(`/folders/${encodeURIComponent(label.id)}`, baseUrl).toString();
}
