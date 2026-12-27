import type { AttachmentContent } from "@/lib/email/attachment-types";
import type { AllowedMailbox } from "./types";

export type BodyFormat = "html" | "text";

export type AddressInput = string | string[];

export type AttachmentInput =
	| { message_id: string; attachment_id: string }
	| { filename: string; content_type?: string; content_base64: string };

export type ComposeInput = {
	from?: string;
	mailbox?: string;
	to?: AddressInput;
	cc?: AddressInput;
	bcc?: AddressInput;
	subject?: string;
	body?: string;
	body_format?: BodyFormat;
	reply_to_message_id?: string;
	reply_all?: boolean;
	scheduled_at?: string;
	attachments?: AttachmentInput[];
};

export type RenderedBody = { html: string; text: string };

export type ComposedMessage = RenderedBody & {
	mailbox: AllowedMailbox;
	/** Bare address, lower case. */
	from: string;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	inReplyTo: string | null;
	references: string[];
	threadId: string | null;
	sourceMessageId: string | null;
	scheduledAt: Date | null;
	attachments: AttachmentContent[];
};

export type DeliveryResult = {
	/** The last three only when repeating an earlier call. */
	status: "sent" | "scheduled" | "already_sent" | "cancelled" | "failed";
	from: string;
	mailbox: string;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	message_id: string;
	thread_id: string | null;
	url: string;
	scheduled_at?: string;
	/** The draft a cancelled delivery went back to. */
	draft_id?: string;
	note?: string;
};

/** Kept as JSON on the audit row that makes a delivery happen once. */
export type DeliveryRecord = {
	state: "sending" | "sent" | "failed" | "unknown";
	/** SHA-256 of the request, so one key cannot stand for two different messages. */
	request: string;
	result?: DeliveryResult;
};
