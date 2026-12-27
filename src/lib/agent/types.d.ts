import type { SessionUser } from "@/lib/auth/types";

export type EmailToolName = "list_emails" | "get_email" | "get_thread" | "search_emails" | "draft_email" | "draft_reply" | "edit_draft" | "review_draft_send" | "mark_email_read" | "move_email" | "move_emails" | "discard_draft";

export type AgentDraftEditInput = {
	draftId: string;
	expectedRevision: number;
	from?: string;
	to?: string;
	cc?: string | null;
	bcc?: string | null;
	subject?: string;
	body?: string;
	scheduledAt?: string | null;
	addAttachments?: { sourceEmailId: string; attachmentId: string }[];
	removeAttachmentIds?: string[];
};

export type AgentToolContext = {
	env: CloudflareEnv;
	user: SessionUser;
	mailboxId: string;
	origin: "chat" | "auto" | "mcp";
	timeZone?: string;
};

export type AgentDraftRecord = {
	userId: string;
	mailboxId: string;
	origin: AgentToolContext["origin"];
	fromAddr: string;
	/** Header-style address lists. */
	to: string;
	cc?: string | null;
	bcc?: string | null;
	subject: string;
	text: string;
	html: string;
	inReplyTo?: string | null;
	/** Message-IDs without angle brackets. */
	references?: string[];
	threadId?: string | null;
	/** The message this draft answers. */
	sourceMessageId?: string | null;
	scheduledAt?: Date | null;
};
