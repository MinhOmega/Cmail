import type { MessageRow } from "./types";

/** A system label id, "FAILED", or a folder id: where a message is. */
export type MailLocation = string;

export type LabelChange = {
	read?: boolean;
	starred?: boolean;
	/** Where the message goes, whatever its place now. */
	to: MailLocation | null;
	/** Places it leaves if it is there: for the archive when INBOX is among them, else for the inbox. */
	leave: MailLocation[];
};

export type MessageState = Pick<MessageRow, "id" | "status" | "folderId" | "read" | "starred" | "snoozedUntil" | "direction" | "providerMessageId">;

export type MessageValues = Partial<Pick<MessageRow, "status" | "folderId" | "read" | "starred" | "snoozedUntil">>;

export type MessagePlan = {
	values: MessageValues;
	/** Set when the message moves. */
	target: MailLocation | null;
	/** What the move teaches the spam filter. */
	feedback: "spam" | "ham" | null;
};
