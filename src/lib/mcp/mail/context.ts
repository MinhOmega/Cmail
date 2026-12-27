import { eq, inArray, sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { schemaDialect } from "@/db/dialect";
import { mailboxes, messages } from "@/db/schema";
import { getEmailAddress } from "@/lib/email/address";
import { listAccessibleMailboxes, hasMailboxPermission } from "@/lib/mailboxes/access";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { MailToolError } from "./define";
import type { AllowedMailbox, MailToolContext, MessageRow } from "./types";

/** D1 binds at most 100 parameters per statement; id lists are read in groups below that. */
export const ID_CHUNK = 80;

export const mailboxField = z.string().trim().min(1).max(320)
	.describe("Mailbox to use: its email address, one of its alias addresses, or its id from list_mailboxes.");
export const messageIdField = z.string().trim().min(1).max(160).describe("Message id returned by a search or read tool.");
export const threadIdField = z.string().trim().min(1).max(998).describe("thread_id returned by a search or read tool.");

export function chunk<T>(items: T[], size = ID_CHUNK): T[][] {
	const groups: T[][] = [];
	for (let index = 0; index < items.length; index += size) groups.push(items.slice(index, index + size));
	return groups;
}

export function listAllowedMailboxes(context: MailToolContext): Promise<AllowedMailbox[]> {
	context.mailboxes ??= listAccessibleMailboxes(getDb(context.env), context.principal.user).then((rows) => {
		const allowed = new Set(context.principal.mailboxIds);
		return rows.filter((row) => allowed.has(row.id)).map((row) => ({
			id: row.id,
			address: `${row.localPart}@${row.hostname}`.toLowerCase(),
			displayName: row.displayName ?? null,
			type: row.type,
			permission: row.permission,
			canSend: hasMailboxPermission(row.permission, "send_on_behalf"),
			canManage: hasMailboxPermission(row.permission, "full_access"),
		}));
	});
	return context.mailboxes;
}

/** Every address the mailbox receives on and may send from: the primary first, then aliases. */
export function listMailboxAddresses(context: MailToolContext, mailboxId: string): Promise<string[]> {
	context.addresses ??= new Map();
	const known = context.addresses.get(mailboxId);
	if (known) return known;
	const db = getDb(context.env);
	const read = db
		.select({ id: mailboxes.id, domainId: mailboxes.domainId, localPart: mailboxes.localPart, useAllDomains: mailboxes.useAllDomains })
		.from(mailboxes)
		.where(eq(mailboxes.id, mailboxId))
		.limit(1)
		.then(([row]) => (row ? getMailboxDomainAddresses(db, row) : []));
	context.addresses.set(mailboxId, read);
	return read;
}

function choices(list: AllowedMailbox[]): string {
	return list.length ? list.map((mailbox) => mailbox.address).join(", ") : "none";
}

async function findMailbox(context: MailToolContext, reference: string): Promise<{ mailbox: AllowedMailbox; address: string }> {
	const allowed = await listAllowedMailboxes(context);
	const byId = allowed.find((mailbox) => mailbox.id === reference);
	if (byId) return { mailbox: byId, address: byId.address };
	const address = getEmailAddress(reference).toLowerCase();
	const primary = allowed.find((mailbox) => mailbox.address === address);
	if (primary) return { mailbox: primary, address };
	if (address.includes("@")) {
		for (const mailbox of allowed) {
			if ((await listMailboxAddresses(context, mailbox.id)).includes(address)) return { mailbox, address };
		}
	}
	// A bare name is accepted only when exactly one mailbox carries it; guessing would read or send from the wrong one.
	const name = reference.trim().toLowerCase();
	const named = allowed.filter((mailbox) => mailbox.address.split("@")[0] === name || mailbox.displayName?.trim().toLowerCase() === name);
	if (named.length === 1) return { mailbox: named[0], address: named[0].address };
	if (named.length > 1) throw new MailToolError(`"${reference}" matches several mailboxes: ${choices(named)}. Pass the full address.`);
	throw new MailToolError(`Mailbox "${reference}" is not available to this connection. Allowed mailboxes: ${choices(allowed)}.`);
}

/** The mailbox a tool names, or the only one there is. Several and none named is an error, never a guess. */
export async function resolveMailbox(context: MailToolContext, reference?: string | null): Promise<AllowedMailbox> {
	if (reference) return (await findMailbox(context, reference)).mailbox;
	const allowed = await listAllowedMailboxes(context);
	if (allowed.length === 1) return allowed[0];
	throw new MailToolError(allowed.length ? `Choose a mailbox. Allowed mailboxes: ${choices(allowed)}.` : "This connection has no mailbox. Reconnect and allow at least one.");
}

/** For reads: the named mailbox, or every allowed one. */
export async function resolveMailboxes(context: MailToolContext, reference?: string | null): Promise<AllowedMailbox[]> {
	if (reference) return [(await findMailbox(context, reference)).mailbox];
	const allowed = await listAllowedMailboxes(context);
	if (!allowed.length) throw new MailToolError("This connection has no mailbox. Reconnect and allow at least one.");
	return allowed;
}

/**
 * The From address and its mailbox. `from` may be any address of an allowed mailbox; `mailbox` alone
 * sends from the address it names. Both must agree.
 */
export async function resolveSender(context: MailToolContext, input: { from?: string | null; mailbox?: string | null }): Promise<{ mailbox: AllowedMailbox; from: string }> {
	let result: { mailbox: AllowedMailbox; address: string };
	if (input.from) {
		result = await findMailbox(context, input.from);
		if (input.mailbox && (await findMailbox(context, input.mailbox)).mailbox.id !== result.mailbox.id) {
			throw new MailToolError(`${input.from} does not belong to mailbox ${input.mailbox}. Pass only one of them, or an address of that mailbox.`);
		}
	} else if (input.mailbox) {
		result = await findMailbox(context, input.mailbox);
	} else {
		const mailbox = await resolveMailbox(context);
		result = { mailbox, address: mailbox.address };
	}
	if (!result.mailbox.canSend) throw new MailToolError(`You can read ${result.mailbox.address} but not send from it.`);
	return { mailbox: result.mailbox, from: result.address };
}

/** Other people's drafts in a shared mailbox stay private, and composer templates are not mail, as in the app. */
export function isVisible(context: MailToolContext, row: Pick<MessageRow, "status" | "userId">): boolean {
	if (row.status === "template") return false;
	return row.status !== "draft" || row.userId === context.principal.user.id;
}

/**
 * Messages by id, limited to the allowed mailboxes and in the order asked for. Unknown, hidden and
 * out-of-scope ids are all reported the same way in `missing`, so an id cannot be probed.
 */
export async function loadMessages(context: MailToolContext, ids: string[]): Promise<{ rows: MessageRow[]; missing: string[] }> {
	const unique = [...new Set(ids)];
	const allowed = new Set((await listAllowedMailboxes(context)).map((mailbox) => mailbox.id));
	const db = getDb(context.env);
	const found = new Map<string, MessageRow>();
	for (const group of chunk(unique)) {
		for (const row of await db.select().from(messages).where(inArray(messages.id, group))) {
			if (row.mailboxId && allowed.has(row.mailboxId) && isVisible(context, row)) found.set(row.id, row);
		}
	}
	return { rows: unique.flatMap((id) => found.get(id) ?? []), missing: unique.filter((id) => !found.has(id)) };
}

export async function loadMessage(context: MailToolContext, id: string): Promise<MessageRow> {
	const { rows } = await loadMessages(context, [id]);
	if (!rows[0]) throw new MailToolError(`Message ${id} was not found in the mailboxes this connection may use.`);
	return rows[0];
}

/** Rejects rows whose mailbox the user may read but not reorganise. */
export async function requireManage(context: MailToolContext, rows: MessageRow[]): Promise<void> {
	const allowed = await listAllowedMailboxes(context);
	for (const row of rows) {
		const mailbox = allowed.find((item) => item.id === row.mailboxId);
		if (!mailbox?.canManage) throw new MailToolError(`You cannot change messages in ${mailbox?.address ?? "this mailbox"}.`);
	}
}

/**
 * `column in (ids)` for a list that can grow with the account. On SQLite a long list travels as one
 * JSON parameter, because D1 allows 100 per statement; the other databases have no such limit.
 */
export function inIds(column: AnyColumn, ids: string[]): SQL {
	return schemaDialect() === "sqlite" && ids.length > 5 ? sql`${column} in (select value from json_each(${JSON.stringify(ids)}))` : inArray(column, ids);
}

export const inMailboxes = (ids: string[]): SQL => inIds(messages.mailboxId, ids);
