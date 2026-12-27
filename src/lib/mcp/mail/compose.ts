import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { agentDraftMetadata, agentSendApprovals, messageAttachments, messages } from "@/db/schema";
import { confirmAgentSend, requestAgentSend } from "@/lib/agent/approvals/utils";
import { insertAgentDraft } from "@/lib/agent/draft-insert";
import { getReplyRecipients } from "@/lib/agent/reply";
import { parseAgentScheduledAt } from "@/lib/agent/schedule";
import { getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { decodeBase64Content, deleteMessageAttachment, loadMessageAttachmentContents, MAX_ATTACHMENT_COUNT, MAX_TOTAL_ATTACHMENT_SIZE, sanitizeFilename, storeMessageAttachments } from "@/lib/email/attachments";
import { getEmailAddress, getEmailAddressList, joinEmailAddressList, normalizeEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import { canonicalRecipient } from "@/lib/email/recipient-address";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { buildSnippet } from "@/lib/email/parse";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { buildReplyReferences, normalizeMessageId, parseMessageIdList } from "@/lib/email/threading";
import { chunk, listMailboxAddresses, loadMessage, loadMessages, resolveSender } from "./context";
import { checkSubject, forwardSubject, isEmptyBody, parseRecipients, renderBody, renderForward, replySubject, uniqueRecipients } from "./compose-utils";
import type { AddressInput, AttachmentInput, BodyFormat, ComposedMessage, ComposeInput, DeliveryResult } from "./compose-types";
import { MailToolError } from "./define";
import { attemptDelivery, deliverOnce, DeliveryUnknownError, reportEarlier, sendOutgoing, type DeliveryAttempt } from "./delivery-utils";
import type { AllowedMailbox, MailToolContext, MessageRow } from "./types";

export function messageUrl(context: MailToolContext, folder: "sent" | "scheduled" | "drafts", id: string): string {
	return new URL(`/${folder}/${encodeURIComponent(id)}`, context.baseUrl).toString();
}

/** Validates everything a message needs before anything is stored or sent. Drafts may be incomplete; sent mail may not. */
export async function composeMessage(context: MailToolContext, input: ComposeInput, complete: boolean): Promise<ComposedMessage> {
	if (input.reply_all && !input.reply_to_message_id) throw new MailToolError("reply_all needs reply_to_message_id, the message being answered.");
	const source = input.reply_to_message_id ? await loadMessage(context, input.reply_to_message_id) : null;
	const sender = source ? await replySender(context, source, input) : await resolveSender(context, input);
	const given = { to: parseRecipients(input.to, "to"), cc: parseRecipients(input.cc, "cc"), bcc: parseRecipients(input.bcc, "bcc") };
	if (source && (!given.to.length || input.reply_all)) {
		const derived = await replyRecipients(context, source, sender.mailbox, !!input.reply_all);
		if (!given.to.length) given.to = derived.to;
		given.cc = [...derived.cc, ...given.cc];
	}
	const recipients = uniqueRecipients(given);
	const subject = input.subject?.trim() || !source ? checkSubject(input.subject ?? "") : replySubject(source.subject);
	const body = renderBody(input.body ?? "", input.body_format);
	if (complete) {
		if (!recipients.to.length) throw new MailToolError("Name at least one recipient in to.");
		if (!subject) throw new MailToolError("The subject is empty. Write one that fits the message, or ask the user.");
		if (isEmptyBody(body)) throw new MailToolError("The body is empty. Nothing was sent.");
	}
	return {
		...sender, ...recipients, ...body, subject,
		inReplyTo: source?.providerMessageId ?? null,
		references: source ? buildReplyReferences(parseMessageIdList(source.references), source.providerMessageId) : [],
		threadId: source ? source.threadId ?? normalizeMessageId(source.providerMessageId) : null,
		sourceMessageId: source?.id ?? null,
		scheduledAt: parseSchedule(input.scheduled_at),
		attachments: await loadAttachments(context, input.attachments ?? []),
	};
}

function parseSchedule(value: string | undefined): Date | null {
	try {
		return parseAgentScheduledAt(value || null);
	} catch (error) {
		throw new MailToolError(`scheduled_at: ${error instanceof Error ? error.message : "invalid time"}. Example: 2026-01-31T09:00:00+07:00.`);
	}
}

/** The address of the holding mailbox that the message was exchanged with, so a reply to an alias comes from it. */
async function ownAddressOf(context: MailToolContext, row: MessageRow): Promise<string> {
	const own = await listMailboxAddresses(context, row.mailboxId!);
	const seen = row.direction === "outbound" ? [normalizeEmailAddress(row.fromAddr)] : [...getEmailAddressList(row.toAddr), ...getEmailAddressList(row.ccAddr)];
	return seen.find((address) => own.includes(address))
		// Mail to name+tag@ arrives at name@.
		?? own.find((address) => seen.some((item) => canonicalRecipient(item) === canonicalRecipient(address))) ?? own[0];
}

async function replySender(context: MailToolContext, source: MessageRow, input: ComposeInput): Promise<{ mailbox: AllowedMailbox; from: string }> {
	if (source.status === "spam" || source.status === "trash") throw new MailToolError(`This message is in ${source.status === "spam" ? "Spam" : "Trash"}, so it cannot be answered. If the user really wants to, move it to the inbox first.`);
	if (source.status === "draft" || source.status === "queued" || source.status === "failed") throw new MailToolError("This message has not been sent, so it cannot be answered.");
	const holding = await resolveSender(context, { from: await ownAddressOf(context, source), mailbox: source.mailboxId });
	if (!input.from && !input.mailbox) return holding;
	const chosen = await resolveSender(context, input);
	if (chosen.mailbox.id !== holding.mailbox.id) throw new MailToolError(`This message belongs to ${holding.mailbox.address}, so the reply must come from that mailbox, not ${chosen.from}. Leave out from and mailbox, or send a new message instead.`);
	// An address that was named wins; a mailbox id or name leaves the choice to the original message.
	return input.from || input.mailbox?.includes("@") ? chosen : holding;
}

async function replyRecipients(context: MailToolContext, source: MessageRow, mailbox: AllowedMailbox, replyAll: boolean): Promise<{ to: string[]; cc: string[] }> {
	// Answering one's own sent message continues with the people it went to.
	if (source.direction === "outbound") return { to: getEmailAddressList(source.toAddr), cc: replyAll ? getEmailAddressList(source.ccAddr) : [] };
	const derived = await getReplyRecipients({ env: context.env, user: context.principal.user, mailboxId: mailbox.id, origin: "mcp" }, source, replyAll);
	return { to: parseRecipients(derived.to, "Reply address"), cc: parseRecipients(derived.cc, "Reply-all address") };
}

async function loadAttachments(context: MailToolContext, inputs: AttachmentInput[]): Promise<AttachmentContent[]> {
	const result: AttachmentContent[] = [];
	for (const input of inputs) {
		if ("message_id" in input) {
			const message = await loadMessage(context, input.message_id);
			const [row] = await getDb(context.env).select().from(messageAttachments).where(and(eq(messageAttachments.id, input.attachment_id), eq(messageAttachments.messageId, message.id), isNull(messageAttachments.trashedAt))).limit(1);
			const object = row && await context.env.BUCKET.get(row.r2Key);
			if (!object) throw new MailToolError(`Attachment ${input.attachment_id} was not found on message ${input.message_id}.`);
			result.push({ filename: row.filename, type: row.contentType, content: await object.arrayBuffer(), disposition: "attachment" });
			continue;
		}
		let content: ArrayBuffer;
		try {
			content = decodeBase64Content(input.content_base64);
		} catch {
			throw new MailToolError(`${input.filename}: content_base64 is not valid base64.`);
		}
		if (!content.byteLength) throw new MailToolError(`${input.filename} is empty.`);
		result.push({ filename: sanitizeFilename(input.filename), type: input.content_type ?? "application/octet-stream", content, disposition: "attachment" });
	}
	await checkAttachmentLimits(context, result.map((item) => item.content.byteLength));
	return result;
}

async function checkAttachmentLimits(context: MailToolContext, sizes: number[]): Promise<void> {
	if (!sizes.length) return;
	if (sizes.length > MAX_ATTACHMENT_COUNT) throw new MailToolError(`A message can have at most ${MAX_ATTACHMENT_COUNT} attachments; this one has ${sizes.length}.`);
	const limit = Math.min(MAX_TOTAL_ATTACHMENT_SIZE, await getOutboundAttachmentMaxMb(context.env) * 1_000_000);
	if (sizes.reduce((total, size) => total + size, 0) > limit) throw new MailToolError(`The attachments exceed the outgoing limit of ${limit / 1_000_000} MB.`);
}

async function describeDelivery(context: MailToolContext, message: Pick<ComposedMessage, "from" | "to" | "cc" | "bcc" | "subject" | "mailbox">, attempt: DeliveryAttempt): Promise<DeliveryResult> {
	// Already out: a failed read here must not look like a failed send.
	const [row] = await getDb(context.env).select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, attempt.messageId)).limit(1).catch(() => []);
	return {
		status: attempt.scheduledAt ? "scheduled" : "sent",
		from: message.from, mailbox: message.mailbox.address, to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject,
		message_id: attempt.messageId, thread_id: row?.threadId ?? null,
		url: messageUrl(context, attempt.scheduledAt ? "scheduled" : "sent", attempt.messageId),
		...(attempt.scheduledAt ? { scheduled_at: attempt.scheduledAt } : {}),
	};
}

export async function sendMessage(context: MailToolContext, input: ComposeInput, idempotencyKey?: string): Promise<DeliveryResult> {
	const deliver = async () => {
		const message = await composeMessage(context, input, true);
		const attempt = await sendOutgoing(context, {
			mailboxId: message.mailbox.id, from: message.from, to: message.to, cc: message.cc, bcc: message.bcc,
			subject: message.subject, html: message.html, text: message.text,
			inReplyTo: message.inReplyTo, references: message.references, threadId: message.threadId,
			attachments: message.attachments, scheduledAt: message.scheduledAt ?? undefined,
		});
		return describeDelivery(context, message, attempt);
	};
	return idempotencyKey ? deliverOnce(context, `send:${idempotencyKey}`, input, deliver) : deliver();
}

export async function createDraft(context: MailToolContext, input: ComposeInput) {
	const message = await composeMessage(context, input, false);
	const userId = context.principal.user.id;
	const sender = await getAuthorizedSenderAddress(context.env, { userId, mailboxId: message.mailbox.id, from: message.from });
	const draftId = await insertAgentDraft(context.env, {
		userId, mailboxId: message.mailbox.id, origin: "mcp", fromAddr: sender.fromAddr,
		to: joinEmailAddressList(message.to), cc: joinEmailAddressList(message.cc), bcc: joinEmailAddressList(message.bcc),
		subject: message.subject, text: message.text, html: message.html,
		inReplyTo: message.inReplyTo, references: message.references, threadId: message.threadId,
		sourceMessageId: message.sourceMessageId, scheduledAt: message.scheduledAt,
	});
	try {
		await storeMessageAttachments(context.env, draftId, message.attachments);
	} catch (error) {
		await deleteMessageWithObjects(context.env, getDb(context.env), draftId, null);
		throw error;
	}
	return {
		status: "draft_created", draft_id: draftId, revision: 1, from: message.from, mailbox: message.mailbox.address,
		to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject, thread_id: message.threadId,
		attachments: message.attachments.length, scheduled_at: message.scheduledAt?.toISOString() ?? null, url: messageUrl(context, "drafts", draftId),
	};
}

async function ownDraft(context: MailToolContext, id: string): Promise<MessageRow> {
	const { rows: [row] } = await loadMessages(context, [id]);
	if (!row || row.status !== "draft" || row.userId !== context.principal.user.id) throw new MailToolError(`Draft ${id} was not found among your drafts.`);
	return row;
}

/** The draft's metadata, added first for one written in the composer. `added` tells whether this call did. */
async function draftMetadata(context: MailToolContext, draft: MessageRow) {
	const db = getDb(context.env);
	const added = await db.insert(agentDraftMetadata).values({ draftId: draft.id, mailboxId: draft.mailboxId!, origin: "mcp" }).onConflictDoNothing().returning({ draftId: agentDraftMetadata.draftId });
	const [metadata] = await db.select().from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, draft.id)).limit(1);
	if (!metadata) throw new MailToolError("The draft was deleted meanwhile.");
	return { metadata, added: added.length > 0 };
}

/** A draft written in the composer has no revision, so edits made there could not be noticed. */
async function requireRevision(context: MailToolContext, draft: MessageRow): Promise<void> {
	const [metadata] = await getDb(context.env).select({ draftId: agentDraftMetadata.draftId }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, draft.id)).limit(1);
	if (!metadata) throw new MailToolError("This draft was written by hand and has no revision yet, so expected_revision cannot protect it. Nothing was changed or sent. Read the draft, then save it with update_draft without expected_revision, for example with its present subject; that returns the revision to use from then on.");
}

export type DraftChanges = {
	draft_id: string;
	expected_revision?: number;
	from?: string;
	to?: AddressInput;
	cc?: AddressInput;
	bcc?: AddressInput;
	subject?: string;
	body?: string;
	body_format?: BodyFormat;
	scheduled_at?: string;
	add_attachments?: AttachmentInput[];
	remove_attachment_ids?: string[];
};

export async function updateDraft(context: MailToolContext, input: DraftChanges) {
	const db = getDb(context.env);
	const draft = await ownDraft(context, input.draft_id);
	const expectedRevision = input.expected_revision;
	const selectors = ["draft_id", "expected_revision", "body_format"];
	if (!Object.entries(input).some(([name, value]) => value !== undefined && !selectors.includes(name))) throw new MailToolError("Pass at least one field to change.");
	const sender = await resolveSender(context, { from: input.from || getEmailAddress(draft.fromAddr), mailbox: draft.mailboxId });
	// Only new lists are checked: a hand-written draft may hold a half-typed address.
	const list = (value: AddressInput | undefined, stored: string | null, label: string) => (value === undefined ? splitEmailAddressList(stored) : parseRecipients(value, label));
	const recipients = uniqueRecipients({ to: list(input.to, draft.toAddr, "to"), cc: list(input.cc, draft.ccAddr, "cc"), bcc: list(input.bcc, draft.bccAddr, "bcc") });
	const subject = input.subject === undefined ? undefined : checkSubject(input.subject);
	const body = input.body === undefined ? null : renderBody(input.body, input.body_format);
	const scheduledAt = input.scheduled_at === undefined ? undefined : parseSchedule(input.scheduled_at);
	const existing = await db.select({ id: messageAttachments.id, size: messageAttachments.size }).from(messageAttachments).where(eq(messageAttachments.messageId, draft.id));
	const removed = new Set(input.remove_attachment_ids);
	const unknown = [...removed].filter((id) => !existing.some((attachment) => attachment.id === id));
	if (unknown.length) throw new MailToolError(`Not attached to this draft: ${unknown.join(", ")}.`);
	const kept = existing.filter((attachment) => !removed.has(attachment.id));
	const additions = await loadAttachments(context, input.add_attachments ?? []);
	if (additions.length) await checkAttachmentLimits(context, [...kept.map((attachment) => attachment.size), ...additions.map((attachment) => attachment.content.byteLength)]);
	const fromAddr = input.from ? (await getAuthorizedSenderAddress(context.env, { userId: draft.userId, mailboxId: draft.mailboxId, from: sender.from })).fromAddr : draft.fromAddr;

	if (expectedRevision !== undefined) await requireRevision(context, draft);
	const { metadata } = await draftMetadata(context, draft);
	const changed = "The draft was changed meanwhile. Read it again and repeat the change on the current version.";
	if (expectedRevision !== undefined && metadata.revision !== expectedRevision) throw new MailToolError(changed);
	const [updated] = await db.update(agentDraftMetadata)
		.set({ revision: sql`${agentDraftMetadata.revision} + 1`, ...(scheduledAt !== undefined ? { scheduledAt } : {}) })
		.where(and(eq(agentDraftMetadata.draftId, draft.id), eq(agentDraftMetadata.revision, metadata.revision)))
		.returning({ revision: agentDraftMetadata.revision, scheduledAt: agentDraftMetadata.scheduledAt });
	if (!updated) throw new MailToolError(changed);
	if (additions.length) await storeMessageAttachments(context.env, draft.id, additions);
	for (const id of removed) await deleteMessageAttachment(context.env, draft.id, id);
	await db.update(messages).set({
		fromAddr,
		...(input.to !== undefined ? { toAddr: joinEmailAddressList(recipients.to) } : {}),
		...(input.cc !== undefined ? { ccAddr: joinEmailAddressList(recipients.cc) || null } : {}),
		...(input.bcc !== undefined ? { bccAddr: joinEmailAddressList(recipients.bcc) || null } : {}),
		...(subject !== undefined ? { subject } : {}),
		...(body ? { textBody: body.text || null, htmlBody: body.html || null, snippet: buildSnippet(body.text || null, null) } : {}),
	}).where(and(eq(messages.id, draft.id), eq(messages.status, "draft")));
	return {
		status: "draft_updated", draft_id: draft.id, revision: updated.revision, from: sender.from, mailbox: sender.mailbox.address,
		...recipients, subject: subject ?? draft.subject ?? "", attachments: kept.length + additions.length,
		scheduled_at: updated.scheduledAt?.toISOString() ?? null, url: messageUrl(context, "drafts", draft.id),
	};
}

export async function deleteDraft(context: MailToolContext, draftId: string) {
	const draft = await ownDraft(context, draftId);
	await deleteMessageWithObjects(context.env, getDb(context.env), draft.id, draft.rawR2Key);
	return { status: "draft_deleted", draft_id: draft.id, subject: draft.subject };
}

/** Sends a stored draft as it stands, at most once however often or concurrently it is called. */
export async function sendDraft(context: MailToolContext, input: { draft_id: string; expected_revision?: number }): Promise<DeliveryResult> {
	const db = getDb(context.env);
	const { env, principal: { user } } = context;
	const { rows: [stored] } = await loadMessages(context, [input.draft_id]);
	// A sent draft waits in Trash under its own id, so a repeated call can still be answered.
	const draft = stored?.userId === user.id && stored.status === "trash" ? stored : await ownDraft(context, input.draft_id);
	const sender = await resolveSender(context, { from: getEmailAddress(draft.fromAddr), mailbox: draft.mailboxId });
	const message = {
		...sender, subject: draft.subject ?? "",
		...uniqueRecipients({ to: parseRecipients(draft.toAddr, "to"), cc: parseRecipients(draft.ccAddr ?? "", "cc"), bcc: parseRecipients(draft.bccAddr ?? "", "bcc") }),
	};
	if (draft.status === "trash") {
		const [sent] = await db.select({ messageId: agentSendApprovals.messageId }).from(agentSendApprovals).where(and(eq(agentSendApprovals.draftId, draft.id), eq(agentSendApprovals.userId, user.id), eq(agentSendApprovals.status, "sent"))).limit(1);
		if (!sent?.messageId) throw new MailToolError(`Draft ${draft.id} was not found among your drafts.`);
		return reportEarlier(context, await describeDelivery(context, message, { messageId: sent.messageId }));
	}
	const missing = [!message.to.length && "a recipient", !message.subject.trim() && "a subject", !draft.textBody?.trim() && !draft.htmlBody?.trim() && "a body"].filter(Boolean);
	if (missing.length) throw new MailToolError(`The draft is incomplete: it needs ${missing.join(" and ")}. Nothing was sent. Complete it with update_draft.`);

	if (input.expected_revision !== undefined) await requireRevision(context, draft);
	return deliverOnce(context, `draft:${draft.id}`, draft.id, async () => {
		const { metadata, added } = await draftMetadata(context, draft);
		if (input.expected_revision !== undefined && metadata.revision !== input.expected_revision) throw new MailToolError("The draft was changed since that revision. Nothing was sent. Read it again and confirm with the user.");
		let approvalId: string | null = null;
		const approve = async (values: Partial<typeof agentSendApprovals.$inferInsert>) => {
			if (approvalId) await db.update(agentSendApprovals).set(values).where(and(eq(agentSendApprovals.id, approvalId), inArray(agentSendApprovals.status, ["pending", "unknown"])));
		};
		let attempt: DeliveryAttempt;
		try {
			attempt = await attemptDelivery(context, { mailboxId: draft.mailboxId!, to: message.to, subject: message.subject }, async () => {
				approvalId = (await requestAgentSend(env, user, draft.id, metadata.revision)).approvalId;
				const outcome = await confirmAgentSend(env, user, approvalId, context.baseUrl);
				if (outcome.status !== "sent" || !outcome.messageId) throw new Error("another delivery of this draft is in progress");
				return { messageId: outcome.messageId, scheduledAt: metadata.scheduledAt?.toISOString() };
			});
		} catch (error) {
			try {
				// Known not to have gone out: let the draft be corrected and sent again.
				if (!(error instanceof DeliveryUnknownError)) await approve({ status: "cancelled" });
				// The composer refuses drafts marked as an assistant's, and this one was written by hand.
				if (added) await db.delete(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, draft.id));
			} catch (cause) {
				// Must not replace the error, which decides whether the draft may be sent again.
				console.error("Unsent draft was not released", cause);
			}
			throw error;
		}
		try {
			// Usually done already; not when a step after the delivery failed. The mail is out, so nothing here may report a failure.
			await approve({ status: "sent", messageId: attempt.messageId });
			await db.update(messages).set({ status: "trash" }).where(and(eq(messages.id, draft.id), eq(messages.status, "draft")));
		} catch (error) {
			console.error("Sent draft was not cleaned up", error);
		}
		return describeDelivery(context, message, attempt);
	});
}

export type ForwardInput = {
	message_ids: string[];
	from?: string;
	mailbox?: string;
	to: AddressInput;
	cc?: AddressInput;
	bcc?: AddressInput;
	note?: string;
	note_format?: BodyFormat;
	idempotency_key?: string;
};

/** Forwards each message as its own mail. All of them are checked before the first one leaves. */
export async function forwardMessages(context: MailToolContext, input: ForwardInput) {
	const recipients = uniqueRecipients({ to: parseRecipients(input.to, "to"), cc: parseRecipients(input.cc, "cc"), bcc: parseRecipients(input.bcc, "bcc") });
	if (!recipients.to.length) throw new MailToolError("Name at least one recipient in to.");
	const note = renderBody(input.note ?? "", input.note_format);
	const { rows, missing } = await loadMessages(context, input.message_ids);
	if (missing.length) throw new MailToolError(`Nothing was forwarded, because these messages were not found: ${missing.join(", ")}.`);
	const unsent = rows.filter((row) => row.status === "draft" || row.status === "queued" || row.status === "failed");
	if (unsent.length) throw new MailToolError(`Nothing was forwarded, because these are drafts or unsent mail: ${unsent.map((row) => row.id).join(", ")}.`);
	const attachments: { messageId: string; size: number }[] = [];
	for (const ids of chunk(rows.map((row) => row.id))) {
		attachments.push(...await getDb(context.env).select({ messageId: messageAttachments.messageId, size: messageAttachments.size }).from(messageAttachments).where(and(inArray(messageAttachments.messageId, ids), isNull(messageAttachments.trashedAt))));
	}
	const plans: { row: MessageRow; sender: { mailbox: AllowedMailbox; from: string }; attachmentCount: number }[] = [];
	for (const row of rows) {
		const sender = input.from || input.mailbox
			? await resolveSender(context, input)
			: await resolveSender(context, { from: await ownAddressOf(context, row), mailbox: row.mailboxId });
		const sizes = attachments.filter((attachment) => attachment.messageId === row.id).map((attachment) => attachment.size);
		await checkAttachmentLimits(context, sizes).catch((error: Error) => { throw new MailToolError(`Nothing was forwarded. Message ${row.id}: ${error.message}`); });
		plans.push({ row, sender, attachmentCount: sizes.length });
	}

	const results: ({ source_message_id: string } & (DeliveryResult | { status: "failed"; error: string }))[] = [];
	for (const { row, sender, attachmentCount } of plans) {
		const deliver = async () => {
			const message = { ...sender, ...recipients, ...renderForward(note, row), subject: forwardSubject(row.subject) };
			const files = await loadMessageAttachmentContents(context.env, row.id);
			if (files.length !== attachmentCount) throw new MailToolError("The message was NOT sent: one of its attachments could not be read from storage.");
			const attempt = await sendOutgoing(context, {
				mailboxId: sender.mailbox.id, from: sender.from, ...recipients, subject: message.subject, html: message.html, text: message.text,
				references: buildReplyReferences(parseMessageIdList(row.references), row.providerMessageId),
				// The thread id belongs to the mailbox that holds the original.
				threadId: sender.mailbox.id === row.mailboxId ? row.threadId : null,
				attachments: files.map((file) => (
					// An inline part nothing refers to would be invisible to the recipient.
					file.disposition === "inline" && !(file.contentId && message.html.includes(`cid:${file.contentId.replace(/^<|>$/g, "")}`)) ? { ...file, disposition: "attachment" as const } : file
				)),
			});
			return describeDelivery(context, message, attempt);
		};
		try {
			const result = input.idempotency_key ? await deliverOnce(context, `forward:${input.idempotency_key}:${row.id}`, { ...input, message_ids: row.id }, deliver) : await deliver();
			results.push({ source_message_id: row.id, ...result });
		} catch (error) {
			if (!(error instanceof MailToolError)) console.error("Forward failed", error);
			results.push({ source_message_id: row.id, status: "failed", error: error instanceof MailToolError ? error.message : "The message could not be prepared and was not sent." });
		}
	}
	const failed = results.filter((result) => result.status === "failed").length;
	return { sent: results.length - failed, failed, results, ...(failed ? { note: "Report which messages failed. Do not forward the others again." } : {}) };
}

