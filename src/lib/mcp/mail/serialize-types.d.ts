import type { MessageRow } from "./types";

export type TextSlice = {
	text: string;
	/** Length of the whole text. */
	length: number;
	truncated: boolean;
	nextOffset: number | null;
};

/** What lists need; bodies and raw headers stay in the database. */
export type SummaryRow = Pick<
	MessageRow,
	| "id" | "mailboxId" | "userId" | "direction" | "fromAddr" | "toAddr" | "ccAddr" | "subject" | "snippet"
	| "status" | "read" | "starred" | "folderId" | "threadId" | "snoozedUntil" | "createdAt"
>;

export type MessageSummary = {
	message_id: string;
	thread_id: string;
	mailbox: string;
	from: string;
	to: string;
	cc?: string;
	subject: string;
	snippet?: string;
	date: string;
	/** Stored state: received, sent, failed, queued, draft, archived, spam or trash. "failed" has no label. */
	status: string;
	unread: boolean;
	label_ids: string[];
	/** Name of the custom label, when the message has one. */
	label?: string;
	has_attachments: boolean;
	snoozed_until?: string;
	scheduled_at?: string;
	/** Drafts made by an assistant only; needed to edit or send them. */
	revision?: number;
	url: string;
};

export type AttachmentSummary = {
	attachment_id: string;
	filename: string;
	content_type: string;
	size: number;
	inline?: true;
	risk?: string;
};

export type MessageBody = {
	body: string;
	body_length: number;
	truncated: boolean;
	next_body_offset?: number;
	/** Set when text is missing that no offset can reach. */
	body_note?: string;
	quoted_text_removed?: true;
};
