import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentDraftMetadata, messages } from "@/db/schema";
import { buildSnippet } from "@/lib/email/parse";
import { formatMessageIdHeader } from "@/lib/email/threading";
import { newId } from "@/lib/ids";
import type { AgentDraftRecord } from "./types";

/** Stores a draft with the metadata that marks it as written by an assistant. Returns its id; it starts at revision 1. */
export async function insertAgentDraft(env: CloudflareEnv, draft: AgentDraftRecord): Promise<string> {
	const db = getDb(env);
	const draftId = newId("msg");
	await db.insert(messages).values({
		id: draftId, userId: draft.userId, mailboxId: draft.mailboxId,
		direction: "outbound", fromAddr: draft.fromAddr, toAddr: draft.to, ccAddr: draft.cc || null, bccAddr: draft.bcc || null,
		subject: draft.subject, textBody: draft.text || null, htmlBody: draft.html || null, snippet: buildSnippet(draft.text || null, null),
		status: "draft", read: true, inReplyTo: draft.inReplyTo ?? null,
		references: draft.references?.length ? formatMessageIdHeader(draft.references) : null,
		threadId: draft.threadId ?? null,
	});
	try {
		await db.insert(agentDraftMetadata).values({ draftId, mailboxId: draft.mailboxId, origin: draft.origin, sourceMessageId: draft.sourceMessageId ?? null, scheduledAt: draft.scheduledAt ?? null });
	} catch (error) {
		await db.delete(messages).where(eq(messages.id, draftId));
		throw error;
	}
	return draftId;
}
