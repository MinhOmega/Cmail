import type { ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { messages } from "@/db/schema";
import type { McpPrincipal } from "@/lib/mcp/types";
import type { MailboxPermission } from "@/lib/mailboxes/types";

export type MailToolScope = "mcp:read" | "mcp:draft" | "mcp:organize" | "mcp:send";

export type MessageRow = typeof messages.$inferSelect;

/** A mailbox this connection was allowed to use, with the owner's current permission on it. */
export type AllowedMailbox = {
	id: string;
	/** Primary address, lower case. */
	address: string;
	displayName: string | null;
	type: string;
	permission: MailboxPermission;
	/** May create and send mail from it. */
	canSend: boolean;
	/** May move, label or trash its messages. */
	canManage: boolean;
};

export type MailToolContext = {
	env: CloudflareEnv;
	principal: McpPrincipal;
	/** Public origin, for links shown to the user. */
	baseUrl: string;
	/** Allowed mailboxes, read once per request. Use `listAllowedMailboxes`. */
	mailboxes?: Promise<AllowedMailbox[]>;
	/** Primary plus alias addresses per mailbox id. Use `listMailboxAddresses`. */
	addresses?: Map<string, Promise<string[]>>;
};

export type MailToolContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export type MailToolDefinition<Schema extends z.ZodObject = z.ZodObject> = {
	name: string;
	title: string;
	description: string;
	scope: MailToolScope;
	annotations: Required<Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint">>;
	inputSchema: Schema;
	/** Returns a JSON-serialisable value, or `toolContent(value, blocks)` to add image blocks. */
	run(context: MailToolContext, args: z.output<Schema>): Promise<unknown>;
};

export type SystemLabelId = "INBOX" | "UNREAD" | "STARRED" | "SENT" | "DRAFT" | "SCHEDULED" | "ARCHIVE" | "SPAM" | "TRASH";

/** One custom label. In Cmail a label is a mailbox folder, and a message sits in at most one. */
export type MailLabel = {
	id: string;
	name: string;
	color: string;
	mailboxId: string;
};
