import { and, eq, gte, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { charIndex, matchEverything } from "@/db/sql";
import { buildSearchConditions } from "@/lib/search/conditions";
import { normalizeTimeZone } from "@/lib/time/utils";
import { inIds, inMailboxes } from "./context";
import { MailToolError } from "./define";
import { listCustomLabels, systemLabelFrom } from "./labels";
import { completeAddress, isAddress, listsAddress } from "./search-address-utils";
import { MAX_QUERY_TERMS, parseMailQuery, periodStart, SUPPORTED_OPERATORS } from "./search-utils";
import type { MailQueryTerm } from "./search-types";
import type { AllowedMailbox, MailLabel, MailToolContext, SystemLabelId } from "./types";

export { parseMailQuery } from "./search-utils";

const EXCLUDED_BY_DEFAULT = ["spam", "trash"];

/**
 * Other people's drafts in a shared mailbox stay private; the same rule as `isVisible`, in SQL.
 * Composer templates are stored as messages but, as in the app, never listed.
 */
export function visibleTo(context: MailToolContext): SQL {
	return and(ne(messages.status, "template"), or(ne(messages.status, "draft"), eq(messages.userId, context.principal.user.id)))!;
}

/** True for every row where `condition` is not true, including where a NULL column makes it unknown. */
const except = (condition: SQL) => sql`(case when ${condition} then 1 else 0 end) = 0`;

/** Not LIKE: D1 refuses patterns over 50 bytes. */
const containsText = (column: typeof messages.subject | typeof messageAttachments.filename | typeof messages.ccAddr, value: string) =>
	sql`${charIndex(sql`coalesce(lower(${column}), '')`, value.toLowerCase())} > 0`;

/** Leaves room within D1's 100 bound parameters for the page cursor, a limit and a caller's own filter. */
const MAX_PARAMETERS = 85;

const SYSTEM_CONDITIONS: Record<SystemLabelId, () => SQL> = {
	INBOX: () => and(eq(messages.status, "received"), isNull(messages.folderId))!,
	UNREAD: () => eq(messages.read, false),
	STARRED: () => eq(messages.starred, true),
	SENT: () => eq(messages.status, "sent"),
	DRAFT: () => eq(messages.status, "draft"),
	SCHEDULED: () => eq(messages.status, "queued"),
	ARCHIVE: () => eq(messages.status, "archived"),
	SPAM: () => eq(messages.status, "spam"),
	TRASH: () => eq(messages.status, "trash"),
};

/** SQL for one system label, matching what `labelIdsOf` shows on a message. */
export const systemLabelCondition = (label: SystemLabelId): SQL => SYSTEM_CONDITIONS[label]();

/** UNREAD and STARRED describe a message; the other labels say where it is. */
const isPlace = (label: SystemLabelId) => label !== "UNREAD" && label !== "STARRED";

/** Runs one part of the query through the app's own search, so both agree on what matches. */
function appSearch(query: string, timeZone: string): SQL {
	const [condition] = buildSearchConditions(query, timeZone);
	if (!condition) throw new MailToolError(`Cannot search for ${query}.`);
	return condition;
}

type Compiled = { condition: SQL; place: boolean };

/**
 * Conditions for a Gmail-style search, limited to `mailboxes` and to drafts the user may see; AND
 * them with anything else. Spam and Trash are left out unless the query or a label names a place.
 */
export async function buildMailSearch(
	context: MailToolContext,
	input: { query?: string | null; label_ids?: string[]; mailboxes: AllowedMailbox[] },
): Promise<SQL[]> {
	const { groups, warnings } = parseMailQuery(input.query);
	if (warnings.length) {
		throw new MailToolError(`This search was not run, because part of it cannot be applied: ${warnings.join("; ")}. Supported: ${SUPPORTED_OPERATORS}.`);
	}
	const labelIds = [...new Set(input.label_ids ?? [])];
	if (labelIds.length > MAX_QUERY_TERMS) throw new MailToolError(`Use at most ${MAX_QUERY_TERMS} label_ids.`);
	const mailboxIds = input.mailboxes.map((mailbox) => mailbox.id);
	const timeZone = normalizeTimeZone(context.principal.user.timeZone);
	const now = new Date();
	let custom: Promise<MailLabel[]> | undefined;

	/** Every custom label meant by a name or id; the same name may exist in several mailboxes. */
	const customLabel = async (reference: string): Promise<SQL> => {
		const labels = await (custom ??= listCustomLabels(context, mailboxIds));
		const name = reference.trim().toLowerCase();
		let found = labels.filter((label) => label.id === reference);
		if (!found.length) found = labels.filter((label) => label.name.toLowerCase() === name);
		// Gmail writes a label with spaces as label:my-label.
		if (!found.length) found = labels.filter((label) => label.name.toLowerCase().replace(/\s+/g, "-") === name);
		if (!found.length) {
			const names = [...new Set(labels.map((label) => label.name))].slice(0, 50).join(", ");
			throw new MailToolError(`Label "${reference}" does not exist in the searched mailboxes. System labels: inbox, unread, starred, sent, draft, scheduled, archive, spam, trash. Custom labels: ${names || "none"}.`);
		}
		return and(eq(messages.status, "received"), inIds(messages.folderId, found.map((label) => label.id)))!;
	};
	const label = async (reference: string): Promise<Compiled> => {
		const system = systemLabelFrom(reference);
		return system ? { condition: systemLabelCondition(system), place: isPlace(system) } : { condition: await customLabel(reference), place: true };
	};

	const compile = async (term: MailQueryTerm): Promise<Compiled> => {
		const filter = (condition: SQL): Compiled => ({ condition, place: false });
		switch (term.kind) {
			case "text": {
				// Operator-like text inside a phrase must stay text for the app's parser.
				const value = term.value.replace(/^-+/, "").replace(/:/g, term.phrase ? " " : ":");
				return filter(appSearch(term.phrase ? `"${value}"` : value, timeZone));
			}
			case "from":
			case "to":
			case "cc": {
				const address = completeAddress(term.value);
				if (address) {
					// The index narrows the rows down; it ignores punctuation, so mary.ann@ and look-alike names pass it.
					const candidates = appSearch(`${term.kind === "from" ? "from" : "to"}:"${address}"`, timeZone);
					const exact = term.kind === "from" ? isAddress(messages.fromAddr, address) : listsAddress(term.kind === "to" ? [messages.toAddr, messages.ccAddr] : [messages.ccAddr], address);
					return filter(and(candidates, exact)!);
				}
				if (term.kind === "cc") return filter(and(...term.value.split(/\s+/).map((word) => containsText(messages.ccAddr, word)))!);
				return filter(appSearch(`${term.kind}:"${term.value}"`, timeZone));
			}
			case "subject": {
				const words = appSearch(`subject:"${term.value}"`, timeZone);
				return filter(term.phrase && /\s/.test(term.value) ? and(words, containsText(messages.subject, term.value))! : words);
			}
			case "filename":
				return filter(sql`exists (select 1 from ${messageAttachments} where ${messageAttachments.messageId} = ${messages.id} and ${messageAttachments.trashedAt} is null and ${containsText(messageAttachments.filename, term.value)})`);
			case "attachment":
				return filter(appSearch("has:attachment", timeZone));
			case "read":
				return filter(eq(messages.read, term.read));
			case "starred":
				return filter(eq(messages.starred, true));
			case "anywhere":
				return { condition: matchEverything, place: true };
			case "in":
			case "label":
				return label(term.value);
			case "after":
			case "before": {
				if (term.at) return filter(term.kind === "after" ? gte(messages.createdAt, term.at) : lt(messages.createdAt, term.at));
				const [condition] = buildSearchConditions(`${term.kind}:${term.day}`, timeZone);
				if (!condition) throw new MailToolError(`${term.kind}:${term.day} is not a calendar date; write it as YYYY-MM-DD.`);
				return filter(condition);
			}
			case "newer_than":
				return filter(gte(messages.createdAt, periodStart(now, term.amount, term.unit)));
			case "older_than":
				return filter(lt(messages.createdAt, periodStart(now, term.amount, term.unit)));
		}
	};

	const compiled: Compiled[][] = [];
	for (const group of groups) {
		const alternatives: Compiled[] = [];
		for (const { term, negate } of group) {
			const { condition, place } = await compile(term);
			// Excluding a place, as in -in:sent, is not a request to look in Spam or Trash.
			alternatives.push(negate ? { condition: except(condition), place: false } : { condition, place });
		}
		compiled.push(alternatives);
	}
	for (const id of labelIds) compiled.push([await label(id)]);

	const conditions = [inMailboxes(mailboxIds), visibleTo(context)];
	const usual = notInArray(messages.status, EXCLUDED_BY_DEFAULT);
	const placeChosen = compiled.some((group) => group.every((item) => item.place));
	const placeOffered = compiled.some((group) => group.some((item) => item.place));
	if (!placeOffered) conditions.push(usual);
	for (const group of compiled) {
		// "in:spam OR from:bob" looks in Spam for the first half only.
		const mixed = !placeChosen && group.some((item) => item.place);
		conditions.push(or(...group.map((item) => (mixed && !item.place ? and(item.condition, usual)! : item.condition)))!);
	}
	const parameters = getDb(context.env).select({ id: messages.id }).from(messages).where(and(...conditions)).toSQL().params.length;
	if (parameters > MAX_PARAMETERS) throw new MailToolError("This search was not run, because it has too many conditions. Use fewer or shorter terms, or split it into several searches.");
	return conditions;
}
