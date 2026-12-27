import { and, count, desc, eq, inArray, isNull, lt, max, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { domains, mailboxes as mailboxTable, messageAttachments, messages, users } from "@/db/schema";
import { assessStoredAttachment } from "@/lib/email/attachments";
import { emailChangesSince, currentChangeScope } from "@/lib/jmap/changes";
import type { JmapContext } from "@/lib/jmap/types";
import { resolveMailboxAvatarKey } from "@/lib/profile/identity-utils";
import { chunk, inMailboxes, listAllowedMailboxes, listMailboxAddresses, loadMessage, loadMessages, mailboxField, messageIdField, resolveMailbox, resolveMailboxes, threadIdField } from "./context";
import { defineMailTool, MailToolError, READ_ONLY, toolContent } from "./define";
import { isSystemLabel, labelUrl, listCustomLabels, SYSTEM_LABELS } from "./labels";
import { checkQuota, getSendingReadiness } from "./quota";
import { buildMailSearch, visibleTo } from "./search";
import { bodyText, listAttachments, messageUrl, newText, summarize, summaryColumns, threadIdOf } from "./serialize";
import { bodyBudget, bytesToBase64, clip, decodeText, decodeToken, encodeToken, isTextLike, jsonLength, MAX_BODY_CHARS, shareBudget, sliceText, sniffImage } from "./serialize-utils";
import type { MessageBody } from "./serialize-types";
import type { AllowedMailbox, MailToolContext, MailToolDefinition, MessageRow, SystemLabelId } from "./types";

const MAX_BATCH = 25;
const THREAD_PAGE = 25;
const MAX_HISTORY_MAILBOXES = 90;
/** Messages over all threads of one batch: headers alone would fill the response beyond this. */
const MAX_BATCH_THREAD_MESSAGES = 60;
const MAX_IMAGE_BYTES = 3_000_000;
const MAX_TEXT_FILE_BYTES = 2_000_000;

const optionalMailbox = mailboxField.optional().describe("Limit to one mailbox: its email address, an alias address, or its id from list_mailboxes. Omit to use every allowed mailbox.");
const pageToken = z.string().min(1).max(1000).optional().describe("next_page_token of the previous page, with the other arguments unchanged. Omit for the first page.");
const maxResults = (limit: number, fallback: number) => z.number().int().min(1).max(limit).default(fallback).describe(`Results per page, at most ${limit}.`);
const labelIds = z.array(z.string().trim().min(1).max(160)).max(10).optional()
	.describe("Only messages having all of these labels: INBOX, UNREAD, STARRED, SENT, DRAFT, SCHEDULED, ARCHIVE, SPAM, TRASH, or a custom label id from list_labels.");
const query = z.string().trim().max(1000).optional().describe(
	"Gmail-style search. Words and \"exact phrases\" match subject, addresses and body. A full address after from:, to: or cc: matches exactly that address; a name or domain matches partly. Operators: from: to: cc: subject: filename: has:attachment is:unread is:read is:starred in:inbox|sent|draft|scheduled|archive|spam|trash|anywhere label:name (label:\"two words\") after:YYYY-MM-DD before:YYYY-MM-DD newer_than:7d older_than:1y (h, d, m, y). Put - before a term to exclude it and OR between two terms for either. Spam and Trash are searched only with in:spam, in:trash or in:anywhere. Other operators are refused, not ignored.",
);
const bodyOffset = z.number().int().min(0).default(0).describe("Character to start the body at. Use next_body_offset of the previous call to read on when truncated is true.");

const byAddress = (list: AllowedMailbox[]) => new Map(list.map((mailbox) => [mailbox.id, mailbox.address]));
const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;

/** Ties a page token to the search it came from: with other filters it would skip or repeat mail. */
async function searchKey(...parts: unknown[]): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
	return Array.from(new Uint8Array(digest).slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readToken(token: string | undefined, key: string, texts: number): { at: Date; ids: string[] } | null {
	if (!token) return null;
	const fields = decodeToken(token);
	const [tokenKey, seconds, ...ids] = fields ?? [];
	if (!fields || typeof tokenKey !== "string" || !Number.isSafeInteger(seconds) || Math.abs(seconds as number) > 8.64e12 || ids.length !== texts || ids.some((id) => typeof id !== "string")) {
		throw new MailToolError("page_token is not valid. Use next_page_token exactly as returned, or omit it to start from the first page.");
	}
	if (tokenKey !== key) throw new MailToolError("page_token belongs to a search with other arguments. Repeat them unchanged, or omit page_token to start from the first page.");
	return { at: new Date((seconds as number) * 1000), ids: ids as string[] };
}

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** Newest first; the id decides between messages of the same second, so pages neither skip nor repeat. */
function olderThan(cursor: { at: Date; ids: string[] } | null): SQL | undefined {
	return cursor ? or(lt(messages.createdAt, cursor.at), and(eq(messages.createdAt, cursor.at), lt(messages.id, cursor.ids[0]))) : undefined;
}

async function listPage(context: MailToolContext, conditions: SQL[], input: { max_results: number; page_token?: string }, key: string) {
	const cursor = readToken(input.page_token, key, 1);
	const rows = await getDb(context.env).select(summaryColumns).from(messages)
		.where(and(...conditions, olderThan(cursor)))
		.orderBy(desc(messages.createdAt), desc(messages.id))
		.limit(input.max_results + 1);
	const page = rows.slice(0, input.max_results);
	const last = page[page.length - 1];
	return { page, next: rows.length > page.length ? encodeToken([key, seconds(last.createdAt), last.id]) : null };
}

const nextPage = (token: string | null) => (token ? { next_page_token: token } : {});

/** Full messages without their bodies. */
async function details(context: MailToolContext, rows: MessageRow[]) {
	const [summaries, attachments] = await Promise.all([summarize(context, rows), listAttachments(context, rows.map((row) => row.id))]);
	// In a batch, long recipient and file lists would leave no room for the texts.
	const [addressLimit, fileLimit] = rows.length > 5 ? [400, 10] : [2_000, 100];
	return rows.map((row, index) => {
		const summary = { ...summaries[index] };
		delete summary.snippet;
		const files = attachments.get(row.id) ?? [];
		return {
			...summary,
			to: clip(row.toAddr, addressLimit),
			...(row.ccAddr ? { cc: clip(row.ccAddr, addressLimit) } : {}),
			...(row.bccAddr && row.direction === "outbound" ? { bcc: clip(row.bccAddr, addressLimit) } : {}),
			...(row.replyTo ? { reply_to: clip(row.replyTo, 500) } : {}),
			...(row.spamVerdict && row.spamVerdict !== "inbox" ? { spam_verdict: row.spamVerdict } : {}),
			attachments: files.slice(0, fileLimit),
			...(files.length > fileLimit ? { more_attachments: files.length - fileLimit } : {}),
		};
	});
}

function bodyFields({ text, cut }: { text: string; cut: boolean }, offset: number, jsonLimit?: number): MessageBody {
	const slice = sliceText(text, offset, MAX_BODY_CHARS, jsonLimit);
	return {
		body: slice.text, body_length: slice.length, truncated: slice.truncated || cut,
		...(slice.nextOffset === null ? {} : { next_body_offset: slice.nextOffset }),
		...(cut ? { body_note: "This HTML email is too long to convert whole: its end is missing here, whatever the offset. The user can read it at url." } : {}),
	};
}

type Thread = { mailboxId: string; threadId: string; rows: MessageRow[]; older: boolean };

/** Which thread a message is in; thread ids repeat between mailboxes, so the mailbox is part of it. */
type ThreadRef = { mailboxId: string; threadId: string; anchorId?: string };

/**
 * One conversation, newest `limit` messages, returned oldest first. Spam and Trash are left out as
 * in the app, unless the message asked for is there or the whole thread is.
 */
async function loadThread(context: MailToolContext, ref: ThreadRef, limit: number, cursor: { at: Date; ids: string[] } | null = null): Promise<Thread | null> {
	const db = getDb(context.env);
	const thread = and(eq(messages.mailboxId, ref.mailboxId), eq(threadKey, ref.threadId), visibleTo(context));
	const usual = notInArray(messages.status, ["spam", "trash"]);
	// Decided for the whole thread, not per page, so that every page shows the same selection.
	const [kept] = await db.select({ id: messages.id }).from(messages).where(and(thread, usual)).limit(1);
	const shown = !kept ? undefined : ref.anchorId ? or(usual, eq(messages.id, ref.anchorId)) : usual;
	const rows = await db.select().from(messages).where(and(thread, shown, olderThan(cursor))).orderBy(desc(messages.createdAt), desc(messages.id)).limit(limit + 1);
	if (!rows.length) return null;
	return { mailboxId: ref.mailboxId, threadId: ref.threadId, rows: rows.slice(0, limit).reverse(), older: rows.length > limit };
}

/** Mailboxes holding a thread with each id. */
async function findThreads(context: MailToolContext, threadIds: string[], list: AllowedMailbox[]): Promise<Map<string, ThreadRef[]>> {
	const db = getDb(context.env);
	const found = new Map<string, ThreadRef[]>();
	for (const group of chunk(threadIds, 40)) {
		const rows = await db.selectDistinct({ mailboxId: messages.mailboxId, threadId: threadKey }).from(messages)
			.where(and(inMailboxes(list.map((mailbox) => mailbox.id)), inArray(threadKey, group), visibleTo(context)));
		for (const row of rows) if (row.mailboxId) found.set(row.threadId, [...(found.get(row.threadId) ?? []), { mailboxId: row.mailboxId, threadId: row.threadId }]);
	}
	return found;
}

/** Threads as shown to the model: each message with only its own new text, bodies sharing one budget. */
async function presentThreads(context: MailToolContext, threads: Thread[]) {
	const addresses = byAddress(await listAllowedMailboxes(context));
	const rows = threads.flatMap((thread) => thread.rows);
	const all = await details(context, rows);
	const conversation = new Set(threads.filter((thread) => thread.rows.length > 1).flatMap((thread) => thread.rows.map((row) => row.id)));
	const texts = rows.map((row) => {
		const body = bodyText(row);
		const latest = conversation.has(row.id) ? newText(body.text) : { text: body.text, quotedRemoved: false };
		// What was cut off the end of the mail is quoted text too when a quotation came before it.
		return { ...latest, cut: body.cut && !latest.quotedRemoved };
	});
	const shares = shareBudget(texts.map((item) => jsonLength(item.text)), bodyBudget(all));
	let index = 0;
	return threads.map((thread) => ({
		thread_id: thread.threadId,
		mailbox: addresses.get(thread.mailboxId) ?? "",
		subject: clip(thread.rows[0].subject ?? "", 300),
		messages: thread.rows.map(() => {
			const position = index++;
			const { quotedRemoved } = texts[position];
			const { next_body_offset, ...body } = bodyFields(texts[position], 0, shares[position]);
			// Offsets of the shortened text do not fit the full body that read_email returns.
			return { ...all[position], ...body, ...(next_body_offset !== undefined && !quotedRemoved ? { next_body_offset } : {}), ...(quotedRemoved ? { quoted_text_removed: true } : {}) };
		}),
	}));
}

async function readThreads(context: MailToolContext, input: { message_ids?: string[]; thread_ids?: string[]; mailbox?: string }) {
	const refs = new Map<string, ThreadRef>();
	const add = (ref: ThreadRef) => {
		const key = JSON.stringify([ref.mailboxId, ref.threadId]);
		if (!refs.has(key)) refs.set(key, ref);
	};
	let missing: string[];
	const list = await resolveMailboxes(context, input.mailbox);
	if (input.message_ids?.length) {
		const loaded = await loadMessages(context, input.message_ids);
		const wanted = new Set(list.map((mailbox) => mailbox.id));
		missing = loaded.missing;
		for (const row of loaded.rows) {
			if (row.mailboxId && wanted.has(row.mailboxId)) add({ mailboxId: row.mailboxId, threadId: threadIdOf(row), anchorId: row.id });
			else missing.push(row.id);
		}
	} else {
		const ids = [...new Set(input.thread_ids ?? [])];
		const found = await findThreads(context, ids, list);
		for (const id of ids) found.get(id)?.forEach(add);
		missing = ids.filter((id) => !found.has(id));
	}
	const all = [...refs.values()];
	const wanted = all.slice(0, MAX_BATCH);
	const limit = Math.min(10, Math.max(2, Math.floor(MAX_BATCH_THREAD_MESSAGES / Math.max(1, wanted.length))));
	const threads = (await Promise.all(wanted.map((ref) => loadThread(context, ref, limit)))).filter((thread): thread is Thread => !!thread);
	const shown = await presentThreads(context, threads);
	return {
		threads: shown.map((thread, index) => ({ ...thread, ...(threads[index].older ? { older_messages_omitted: true } : {}) })),
		...(missing.length ? { not_found: missing } : {}),
		...(all.length > wanted.length ? { not_read: all.slice(MAX_BATCH).map((ref) => ({ thread_id: ref.threadId, mailbox: byAddress(list).get(ref.mailboxId) })) } : {}),
	};
}

/** The JMAP change log, seen through this connection's mailboxes. */
function changeContext(context: MailToolContext, list: AllowedMailbox[]): JmapContext {
	const { user, keyId } = context.principal;
	return {
		env: context.env, db: getDb(context.env), accountId: user.id, origin: context.baseUrl, createdIds: {}, memo: {},
		auth: { keyId, keyKind: "mcp", userId: user.id, email: user.email, scopes: [], mailboxIds: list.map((mailbox) => mailbox.id), user: user as JmapContext["auth"]["user"] },
	};
}

type LabelCount = { total: number; unread: number };

/** Messages per place in each mailbox, from one grouped query that a covering index answers. */
async function countLabels(context: MailToolContext, mailboxIds: string[]) {
	const db = getDb(context.env);
	const columns = {
		mailboxId: messages.mailboxId, status: messages.status, folderId: messages.folderId, read: messages.read, starred: messages.starred, total: count(),
	};
	const grouped = [messages.mailboxId, messages.status, messages.folderId, messages.read, messages.starred] as const;
	const [mail, drafts] = await Promise.all([
		db.select(columns).from(messages).where(and(inMailboxes(mailboxIds), notInArray(messages.status, ["draft", "template"]))).groupBy(...grouped),
		db.select(columns).from(messages).where(and(inMailboxes(mailboxIds), eq(messages.status, "draft"), eq(messages.userId, context.principal.user.id))).groupBy(...grouped),
	]);
	const places: Record<string, SystemLabelId> = { sent: "SENT", draft: "DRAFT", queued: "SCHEDULED", archived: "ARCHIVE", spam: "SPAM", trash: "TRASH" };
	const counts = new Map<string, LabelCount>();
	for (const row of [...mail, ...drafts]) {
		const total = Number(row.total);
		const labels: (string | undefined)[] = [row.status === "received" ? row.folderId ?? "INBOX" : places[row.status]];
		// As in search, unread and starred leave out Spam and Trash.
		if (row.status !== "spam" && row.status !== "trash") labels.push(row.read ? undefined : "UNREAD", row.starred ? "STARRED" : undefined);
		for (const label of labels) {
			if (!label) continue;
			const key = `${row.mailboxId}\n${label}`;
			const current = counts.get(key) ?? { total: 0, unread: 0 };
			counts.set(key, { total: current.total + total, unread: current.unread + (row.read ? 0 : total) });
		}
	}
	return (mailboxId: string, label: string): LabelCount => counts.get(`${mailboxId}\n${label}`) ?? { total: 0, unread: 0 };
}

async function readImage(context: MailToolContext, key: string, limit: number): Promise<{ data: string; mimeType: string } | null> {
	const object = await context.env.BUCKET.get(key);
	if (!object) return null;
	const bytes = new Uint8Array(await object.arrayBuffer());
	const mimeType = sniffImage(bytes);
	return mimeType && bytes.length <= limit ? { data: bytesToBase64(bytes), mimeType } : null;
}

export const readTools: MailToolDefinition[] = [
	defineMailTool({
		name: "list_mailboxes",
		title: "List mailboxes",
		description: "List the mailboxes this connection may use, with the user's rights on each. Call it first when the user names a mailbox loosely or it is unclear which mailbox to use. Pass the address as mailbox to other tools.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({}),
		async run(context) {
			const list = await listAllowedMailboxes(context);
			return { mailboxes: list.map((mailbox) => ({ mailbox_id: mailbox.id, address: mailbox.address, display_name: mailbox.displayName, type: mailbox.type, permission: mailbox.permission, can_send: mailbox.canSend, can_organize: mailbox.canManage })) };
		},
	}),
	defineMailTool({
		name: "get_profile",
		title: "Get profile",
		description: "Get the Cmail account behind this connection: name, email, time zone, allowed mailboxes and granted permissions. Use it to learn who \"me\" is. history_cursor can be passed to list_history later to see what changed since now.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({}),
		async run(context) {
			const { user, scopes } = context.principal;
			const list = await listAllowedMailboxes(context);
			return {
				name: user.name, email: user.email, time_zone: user.timeZone ?? "UTC", mailboxes: list.map((mailbox) => mailbox.address), permissions: scopes,
				history_cursor: (await currentChangeScope(changeContext(context, list))).state,
			};
		},
	}),
	defineMailTool({
		name: "fetch_profile_photo",
		title: "Get profile photo",
		description: "Get the profile photo of the account, or of one mailbox when mailbox is given, as an image. Photos of other correspondents are not available.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ mailbox: mailboxField.optional().describe("Mailbox whose photo to get. Omit for the account's own photo.") }),
		async run(context, args) {
			const db = getDb(context.env);
			let owner = context.principal.user.email;
			let key: string | null;
			if (args.mailbox) {
				const mailbox = await resolveMailbox(context, args.mailbox);
				const [row] = await db
					.select({ avatarKey: mailboxTable.avatarKey, type: mailboxTable.type, localPart: mailboxTable.localPart, hostname: domains.hostname, ownerEmail: users.email, ownerAvatarKey: users.avatarKey })
					.from(mailboxTable)
					.innerJoin(domains, eq(mailboxTable.domainId, domains.id))
					.innerJoin(users, eq(mailboxTable.userId, users.id))
					.where(eq(mailboxTable.id, mailbox.id))
					.limit(1);
				owner = mailbox.address;
				key = row ? resolveMailboxAvatarKey(row, row.ownerEmail, row.ownerAvatarKey) : null;
			} else {
				const [row] = await db.select({ avatarKey: users.avatarKey }).from(users).where(eq(users.id, context.principal.user.id)).limit(1);
				key = row?.avatarKey ?? null;
			}
			const image = key ? await readImage(context, key, MAX_IMAGE_BYTES) : null;
			return image ? toolContent({ address: owner, has_photo: true }, [{ type: "image", ...image }]) : { address: owner, has_photo: false };
		},
	}),
	defineMailTool({
		name: "get_recent_emails",
		title: "Get recent emails",
		description: "List the most recently received emails, newest first, including those filed under custom labels. Use it for \"what's new\" or \"check my mail\". For mail from a certain sender or about a topic use search_emails. Shows a snippet only: call read_email or batch_read_email for the text.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ mailbox: optionalMailbox, unread_only: z.boolean().default(false), max_results: maxResults(50, 20), page_token: pageToken }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			const ids = list.map((mailbox) => mailbox.id);
			const conditions = [inMailboxes(ids), eq(messages.status, "received"), ...(args.unread_only ? [eq(messages.read, false)] : [])];
			const { page, next } = await listPage(context, conditions, args, await searchKey("recent", ids, args.unread_only));
			return { emails: await summarize(context, page), ...nextPage(next) };
		},
	}),
	defineMailTool({
		name: "search_emails",
		title: "Search emails",
		description: "Search emails and list the matches, newest first, each with the mailbox it is in. This is the main way to find mail. Example: the newest mail from Zoe in the sales mailbox is mailbox \"sales@example.com\", query \"from:zoe\", max_results 1; then call read_email with its message_id for the full text, or read_email_thread for the conversation. A message with status \"failed\" was never delivered; in:sent does not include those. To collect ids for a bulk change use search_email_ids.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ query, mailbox: optionalMailbox, label_ids: labelIds, max_results: maxResults(50, 20), page_token: pageToken }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			const conditions = await buildMailSearch(context, { query: args.query, label_ids: args.label_ids, mailboxes: list });
			const { page, next } = await listPage(context, conditions, args, await searchKey("search", list.map((mailbox) => mailbox.id), args.query ?? "", args.label_ids ?? []));
			return { emails: await summarize(context, page), searched_mailboxes: list.map((mailbox) => mailbox.address), ...nextPage(next) };
		},
	}),
	defineMailTool({
		name: "search_email_ids",
		title: "Search email ids",
		description: "Like search_emails but returns only message ids, up to 500 per page, plus the total number of matches on the first page. Use it before labelling, archiving or trashing many messages. Show the user the total, and a sample from search_emails with the same query, before changing them.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ query, mailbox: optionalMailbox, label_ids: labelIds, max_results: maxResults(500, 100), page_token: pageToken }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			const conditions = await buildMailSearch(context, { query: args.query, label_ids: args.label_ids, mailboxes: list });
			const { page, next } = await listPage(context, conditions, args, await searchKey("ids", list.map((mailbox) => mailbox.id), args.query ?? "", args.label_ids ?? []));
			const [matches] = args.page_token ? [] : await getDb(context.env).select({ total: count() }).from(messages).where(and(...conditions));
			return { message_ids: page.map((row) => row.id), ...(matches ? { total: Number(matches.total) } : {}), ...nextPage(next) };
		},
	}),
	defineMailTool({
		name: "search_thread_ids",
		title: "Search thread ids",
		description: "Find conversations: returns the thread_id and mailbox of every thread with a matching message, most recent match first. Use it when the user asks about conversations rather than single messages, then call read_email_thread or batch_read_thread. The same thread_id can exist in two mailboxes; pass mailbox along with it.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ query, mailbox: optionalMailbox, label_ids: labelIds, max_results: maxResults(200, 50), page_token: pageToken }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			const conditions = await buildMailSearch(context, { query: args.query, label_ids: args.label_ids, mailboxes: list });
			const key = await searchKey("threads", list.map((mailbox) => mailbox.id), args.query ?? "", args.label_ids ?? []);
			const cursor = readToken(args.page_token, key, 2);
			const db = getDb(context.env);
			// Paged over a derived table: MySQL cannot name the grouped expression's columns in HAVING.
			const threads = db
				.select({ threadId: threadKey.as("thread_key"), mailboxId: sql<string>`${messages.mailboxId}`.as("thread_mailbox"), newest: max(messages.createdAt).as("newest"), matches: count().as("matches") })
				.from(messages)
				.where(and(...conditions))
				.groupBy(messages.mailboxId, threadKey)
				.as("threads");
			const at = cursor && sql.param(cursor.at, messages.createdAt);
			const rows = await db.select().from(threads)
				.where(cursor ? sql`(${threads.newest} < ${at} or (${threads.newest} = ${at} and (${threads.threadId} < ${cursor.ids[0]} or (${threads.threadId} = ${cursor.ids[0]} and ${threads.mailboxId} < ${cursor.ids[1]}))))` : undefined)
				.orderBy(desc(threads.newest), desc(threads.threadId), desc(threads.mailboxId))
				.limit(args.max_results + 1);
			const page = rows.slice(0, args.max_results);
			const addresses = byAddress(list);
			const last = page[page.length - 1];
			return {
				threads: page.map((row) => ({ thread_id: row.threadId, mailbox: addresses.get(row.mailboxId), matching_messages: Number(row.matches), latest_match: row.newest?.toISOString() })),
				...nextPage(rows.length > page.length ? encodeToken([key, seconds(last.newest!), last.threadId, last.mailboxId]) : null),
			};
		},
	}),
	defineMailTool({
		name: "read_email",
		title: "Read email",
		description: `Read one email in full: headers, text and attachment list. Reading does not mark it as read. Up to ${MAX_BODY_CHARS} characters of text come back at once; when truncated is true, call again with body_offset set to next_body_offset. Use read_email_thread for the whole conversation, for example before replying, and read_attachment for a file. For drafts, revision is the version to pass when editing or sending.`,
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ message_id: messageIdField, body_offset: bodyOffset }),
		async run(context, args) {
			const row = await loadMessage(context, args.message_id);
			const content = bodyText(row);
			if (args.body_offset > 0 && args.body_offset >= content.text.length) throw new MailToolError(`body_offset is past the end of this message, whose text has ${content.text.length} characters.`);
			const [email] = await details(context, [row]);
			return { ...email, ...bodyFields(content, args.body_offset) };
		},
	}),
	defineMailTool({
		name: "batch_read_email",
		title: "Read several emails",
		description: `Read up to ${MAX_BATCH} emails in one call, for example to summarise search results. Prefer it over repeated read_email calls. Long texts are shortened to fit; where truncated is true, continue with read_email and body_offset set to next_body_offset. Unavailable ids are listed in not_found.`,
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ message_ids: z.array(messageIdField).min(1).max(MAX_BATCH) }),
		async run(context, args) {
			const { rows, missing } = await loadMessages(context, args.message_ids);
			const emails = await details(context, rows);
			const texts = rows.map(bodyText);
			const shares = shareBudget(texts.map(({ text }) => jsonLength(text)), bodyBudget(emails));
			return { emails: emails.map((email, index) => ({ ...email, ...bodyFields(texts[index], 0, shares[index]) })), ...(missing.length ? { not_found: missing } : {}) };
		},
	}),
	defineMailTool({
		name: "read_email_thread",
		title: "Read email thread",
		description: `Read a conversation, oldest message first, given any message_id in it (preferred) or its thread_id. Use it to summarise a discussion or before drafting a reply. Text quoted from earlier messages is removed (quoted_text_removed); read_email returns a message in full. Shows the latest ${THREAD_PAGE} messages; next_page_token leads to older ones. Messages in Spam or Trash are left out.`,
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({
			message_id: messageIdField.optional(),
			thread_id: threadIdField.optional(),
			mailbox: mailboxField.optional().describe("Mailbox the thread is in. Needed only with a thread_id that exists in several mailboxes."),
			page_token: pageToken,
		}),
		async run(context, args) {
			let ref: ThreadRef;
			if (args.message_id) {
				const row = await loadMessage(context, args.message_id);
				if (args.mailbox && (await resolveMailbox(context, args.mailbox)).id !== row.mailboxId) throw new MailToolError(`Message ${row.id} is not in mailbox ${args.mailbox}. Omit mailbox.`);
				ref = { mailboxId: row.mailboxId!, threadId: threadIdOf(row), anchorId: row.id };
			} else if (args.thread_id) {
				const list = await resolveMailboxes(context, args.mailbox);
				const found = (await findThreads(context, [args.thread_id], list)).get(args.thread_id) ?? [];
				if (!found.length) throw new MailToolError(`Thread ${args.thread_id} was not found in the mailboxes this connection may use.`);
				if (found.length > 1) throw new MailToolError(`Thread ${args.thread_id} exists in several mailboxes: ${found.map((item) => byAddress(list).get(item.mailboxId)).join(", ")}. Pass one as mailbox.`);
				ref = found[0];
			} else {
				throw new MailToolError("Pass message_id or thread_id.");
			}
			const key = await searchKey("thread", ref.mailboxId, ref.threadId);
			const cursor = readToken(args.page_token, key, 1);
			const thread = await loadThread(context, ref, THREAD_PAGE, cursor);
			if (!thread) return { thread_id: ref.threadId, mailbox: byAddress(await listAllowedMailboxes(context)).get(ref.mailboxId), messages: [] };
			const [shown] = await presentThreads(context, [thread]);
			return { ...shown, ...nextPage(thread.older ? encodeToken([key, seconds(thread.rows[0].createdAt), thread.rows[0].id]) : null) };
		},
	}),
	defineMailTool({
		name: "batch_read_email_threads",
		title: "Read several email threads",
		description: `Read the conversations that up to ${MAX_BATCH} messages belong to, for example from search_emails results. Messages of the same thread return it once. If message_ids is given, thread_ids is ignored. Each thread shows its latest messages, fewer the more threads are asked for; where older_messages_omitted is true, call read_email_thread for the rest.`,
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ message_ids: z.array(messageIdField).max(MAX_BATCH).optional(), thread_ids: z.array(threadIdField).max(MAX_BATCH).optional(), mailbox: optionalMailbox }),
		async run(context, args) {
			if (!args.message_ids?.length && !args.thread_ids?.length) throw new MailToolError("Pass message_ids or thread_ids.");
			return readThreads(context, args);
		},
	}),
	defineMailTool({
		name: "batch_read_thread",
		title: "Read threads by id",
		description: `Read up to ${MAX_BATCH} conversations by thread_id, as returned by search_thread_ids. A thread_id found in several mailboxes returns each of them unless mailbox is given. Otherwise the same as batch_read_email_threads, which also accepts message ids.`,
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ thread_ids: z.array(threadIdField).min(1).max(MAX_BATCH), mailbox: optionalMailbox }),
		run: (context, args) => readThreads(context, args),
	}),
	defineMailTool({
		name: "list_drafts",
		title: "List drafts",
		description: "List the user's own unsent drafts, newest first. Drafts of other people sharing a mailbox are never shown. message_id is the draft's id, and revision, present on drafts made by an assistant, is the version to pass when editing or sending. Call read_email for the full text.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ mailbox: optionalMailbox, max_results: maxResults(50, 20), page_token: pageToken }),
		async run(context, args) {
			const ids = (await resolveMailboxes(context, args.mailbox)).map((mailbox) => mailbox.id);
			const conditions = [inMailboxes(ids), eq(messages.status, "draft"), eq(messages.userId, context.principal.user.id)];
			const { page, next } = await listPage(context, conditions, args, await searchKey("drafts", ids));
			return { drafts: await summarize(context, page), ...nextPage(next) };
		},
	}),
	defineMailTool({
		name: "list_labels",
		title: "List labels",
		description: "List labels per mailbox with total and unread counts. System labels (INBOX, SENT, ...) describe where a message is or its state. Custom labels are the mailbox's folders: a message has at most one, and each label belongs to one mailbox. Call it for \"how many unread\" questions, or to get a label id for label_ids and for labelling messages.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ mailbox: optionalMailbox }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			const ids = list.map((mailbox) => mailbox.id);
			const [custom, counts] = await Promise.all([listCustomLabels(context, ids), countLabels(context, ids)]);
			return {
				mailboxes: list.map((mailbox) => ({
					mailbox: mailbox.address,
					system_labels: Object.keys(SYSTEM_LABELS).filter(isSystemLabel).map((id) => ({ label_id: id, name: SYSTEM_LABELS[id], ...counts(mailbox.id, id) })),
					custom_labels: custom.filter((label) => label.mailboxId === mailbox.id).map((label) => ({ label_id: label.id, name: label.name, color: label.color, ...counts(mailbox.id, label.id), url: labelUrl(context.baseUrl, label) })),
				})),
			};
		},
	}),
	defineMailTool({
		name: "list_history",
		title: "List mailbox changes",
		description: "See what changed since an earlier point: messages added, changed (read, moved, labelled, edited) or removed. Call it without cursor to get the current cursor, keep that, and pass it later with the same mailbox argument. When has_more is true, call again with the new cursor. Changes are kept for 30 days. To simply see new mail use get_recent_emails.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ cursor: z.string().min(1).max(200).optional().describe("cursor from an earlier list_history call, or history_cursor from get_profile."), mailbox: optionalMailbox, max_results: maxResults(200, 100) }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			// The change log is read in one statement, which D1 limits to 100 bound parameters.
			if (args.cursor && list.length > MAX_HISTORY_MAILBOXES) throw new MailToolError(`Changes can be listed for at most ${MAX_HISTORY_MAILBOXES} mailboxes at once. Pass mailbox, both here and when getting the cursor.`);
			const changes = changeContext(context, list);
			if (!args.cursor) return { cursor: (await currentChangeScope(changes)).state, added: [], changed: [], removed_message_ids: [], has_more: false };
			const result = await emailChangesSince(changes, { sinceState: args.cursor, maxChanges: args.max_results });
			if (!("newState" in result)) {
				throw new MailToolError("This cursor can no longer be used: it is over 30 days old, not a cursor from this tool, was made with another mailbox argument, or the allowed mailboxes have changed. Call list_history without cursor for a new one, and search_emails with after: to look back.");
			}
			const ids = [...result.created, ...result.updated];
			const db = getDb(context.env);
			const rows = (await Promise.all(chunk(ids).map((group) => db.select(summaryColumns).from(messages).where(and(inArray(messages.id, group), visibleTo(context)))))).flat();
			const allowed = new Set(list.map((mailbox) => mailbox.id));
			const shown = new Map((await summarize(context, rows.filter((row) => row.mailboxId && allowed.has(row.mailboxId)))).map((row) => [row.message_id, row]));
			const pick = (wanted: string[]) => wanted.flatMap((id) => shown.get(id) ?? []);
			return { cursor: result.newState, added: pick(result.created), changed: pick(result.updated), removed_message_ids: result.destroyed, has_more: result.hasMoreChanges };
		},
	}),
	defineMailTool({
		name: "list_sending_addresses",
		title: "List sending addresses",
		description: "List every address each mailbox may send from, main address first and then its aliases, and whether sending works for each. Call it before writing a draft or email when the user has several addresses or asks to send from a particular one.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ mailbox: optionalMailbox }),
		async run(context, args) {
			const list = await resolveMailboxes(context, args.mailbox);
			const addresses = await Promise.all(list.map((mailbox) => listMailboxAddresses(context, mailbox.id)));
			const hostname = (address: string) => address.slice(address.lastIndexOf("@") + 1);
			const readiness = await getSendingReadiness(context, addresses.flat().map(hostname));
			return {
				mailboxes: list.map((mailbox, index) => ({
					mailbox: mailbox.address,
					display_name: mailbox.displayName,
					...(mailbox.canSend ? {} : { note: "You may read this mailbox but not send from it." }),
					addresses: addresses[index].map((address) => {
						const sending = readiness.get(hostname(address));
						const canSend = mailbox.canSend && !!sending?.ready;
						return { address, primary: address === mailbox.address, can_send: canSend, ...(!canSend && sending?.note ? { note: sending.note } : {}) };
					}),
				})),
			};
		},
	}),
	defineMailTool({
		name: "read_attachment",
		title: "Read attachment",
		description: "Read one attachment of an email, by attachment_id from read_email or by its exact filename. Text files (txt, csv, json, html, ics, ...) come back as text and images as images. Other types such as PDF or Office files return only their details and a link the user can open. Files that could run code are never returned.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({
			message_id: messageIdField,
			attachment_id: z.string().trim().min(1).max(160).optional(),
			filename: z.string().min(1).max(1000).optional().describe("Exact file name, used when attachment_id is not given."),
			text_offset: z.number().int().min(0).default(0).describe("For long text files: next_text_offset of the previous call."),
		}),
		async run(context, args) {
			if (!args.attachment_id && !args.filename) throw new MailToolError("Pass attachment_id or filename.");
			const message = await loadMessage(context, args.message_id);
			const files = await getDb(context.env).select().from(messageAttachments).where(and(eq(messageAttachments.messageId, message.id), isNull(messageAttachments.trashedAt)));
			const matching = files.filter((file) => (args.attachment_id ? file.id === args.attachment_id : file.filename === args.filename));
			if (!matching.length) {
				throw new MailToolError(`This message has no attachment ${args.attachment_id ? `with id ${args.attachment_id}` : `named "${args.filename}"`}. Attachments: ${files.slice(0, 50).map((file) => `${clip(file.filename, 200)} (${file.id})`).join(", ") || "none"}.`);
			}
			if (matching.length > 1) throw new MailToolError(`Several attachments are named "${args.filename}". Pass attachment_id: ${matching.map((file) => `${file.id} (${file.size} bytes)`).join(", ")}.`);
			const [file] = matching;
			const risk = await assessStoredAttachment(context.env, { filename: file.filename, type: file.contentType, size: file.size, r2Key: file.r2Key });
			const info = {
				message_id: message.id, attachment_id: file.id, filename: file.filename, content_type: file.contentType, size: file.size,
				...(risk.level === "ok" ? {} : { risk: `${risk.level}: ${risk.reasons.join(" ")}` }),
				url: messageUrl(context.baseUrl, message),
			};
			if (risk.level === "blocked") return { ...info, note: "The content is withheld because this file could be dangerous. Warn the user before they open it." };
			const type = file.contentType.toLowerCase();
			if (/^image\/(png|jpe?g|gif|webp)\b/.test(type) || (/^application\/octet-stream\b/.test(type) && /\.(png|jpe?g|gif|webp)$/i.test(file.filename))) {
				if (file.size > MAX_IMAGE_BYTES) return { ...info, note: `The image is larger than ${MAX_IMAGE_BYTES / 1_000_000} MB. The user can open it from the message at url.` };
				const image = await readImage(context, file.r2Key, MAX_IMAGE_BYTES);
				return image ? toolContent(info, [{ type: "image", ...image }]) : { ...info, note: "The image could not be read. The user can try it from the message at url." };
			}
			if (isTextLike(file.filename, file.contentType)) {
				const partial = file.size > MAX_TEXT_FILE_BYTES;
				const object = await context.env.BUCKET.get(file.r2Key, partial ? { range: { offset: 0, length: MAX_TEXT_FILE_BYTES } } : undefined);
				if (!object) return { ...info, note: "The stored file is missing." };
				const text = decodeText(new Uint8Array(await object.arrayBuffer()));
				if (text !== null) {
					if (args.text_offset > 0 && args.text_offset >= text.length) throw new MailToolError(`text_offset is past the end of the readable text, which has ${text.length} characters.`);
					const slice = sliceText(text, args.text_offset, MAX_BODY_CHARS);
					return {
						...info, text: slice.text, text_length: slice.length, truncated: slice.truncated || partial,
						...(slice.nextOffset === null ? {} : { next_text_offset: slice.nextOffset }),
						...(partial ? { note: `Only the first ${MAX_TEXT_FILE_BYTES / 1_000_000} MB of this file can be read here. The rest is available from the message at url.` } : {}),
					};
				}
			}
			return { ...info, note: "This file type cannot be read here. The user can open it from the message at url." };
		},
	}),
	defineMailTool({
		name: "check_quota",
		title: "Check sending quota",
		description: "Check whether and how much the user can still send: which mailboxes can send and through which provider, their messages sent, failed and waiting today (since 00:00 UTC), and the recipient and attachment limits. The primary administrator also sees the provider's own limit where it reports one; null means the provider does not say, so do not guess a number. Call it before sending to many people or when a send failed.",
		scope: "mcp:read",
		annotations: READ_ONLY,
		inputSchema: z.strictObject({ mailbox: optionalMailbox }),
		run: async (context, args) => checkQuota(context, await resolveMailboxes(context, args.mailbox)),
	}),
];
