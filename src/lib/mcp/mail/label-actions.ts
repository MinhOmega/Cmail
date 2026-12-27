import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { folders, mailboxes, messages } from "@/db/schema";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { DEFAULT_FOLDER_COLOR } from "@/lib/folders/colors";
import { newId } from "@/lib/ids";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { applySpamFeedback } from "@/lib/spam/feedback";
import { chunk, inIds, listAllowedMailboxes, loadMessages, requireManage, resolveMailbox } from "./context";
import { MailToolError } from "./define";
import { findCustomLabel, isSystemLabel, labelIdsOf, labelUrl, listCustomLabels, systemLabelFrom } from "./labels";
import type { LabelChange, MessagePlan, MessageState } from "./label-actions-types";
import { isMove, planMessage, resolveLabelChange, resolveLabelColor } from "./label-actions-utils";
import { buildMailSearch } from "./search";
import type { AllowedMailbox, MailLabel, MailToolContext, MessageRow } from "./types";

export const BULK_CAP = 5_000;
const BULK_PAGE = 400;

type Planned = { row: MessageState & Pick<MessageRow, "mailboxId">; plan: MessagePlan };

const ACTIONS: Record<string, string> = { INBOX: "inbox", SENT: "inbox", ARCHIVE: "archive", TRASH: "trash", SPAM: "spam" };

/** What the app's own bulk action records for the same change; returning mail to the inbox and stars are not recorded there. */
function auditEntry(plan: MessagePlan): { action: string; bulkAction: string } | null {
	const bulkAction = plan.target ? ACTIONS[plan.target] ?? "folder" : null;
	if (bulkAction) return bulkAction === "inbox" || plan.feedback === "spam" ? null : { action: "email.delete", bulkAction };
	return plan.values.read === undefined ? null : { action: "email.read", bulkAction: plan.values.read ? "read" : "unread" };
}

/** Writes checked plans. Returns the ids that could not be changed. */
async function applyPlans(context: MailToolContext, items: Planned[], audit: "each" | "together"): Promise<Set<string>> {
	const db = getDb(context.env);
	const { user } = context.principal;
	const failed = new Set<string>();
	const groups = new Map<string, Planned[]>();
	for (const item of items) {
		const { row, plan } = item;
		if (!Object.keys(plan.values).length) continue;
		if (plan.feedback && !await applySpamFeedback(context.env, user, row.id, plan.feedback)) {
			failed.add(row.id);
			continue;
		}
		const key = JSON.stringify([plan.values, plan.target]);
		groups.set(key, [...(groups.get(key) ?? []), item]);
	}
	for (const group of groups.values()) {
		const { plan } = group[0];
		for (const part of chunk(group)) {
			const ids = part.map((item) => item.row.id);
			await db.update(messages).set(plan.values).where(and(
				inArray(messages.id, ids),
				// Something may have been queued for sending since it was read.
				...(plan.target ? [notInArray(messages.status, ["draft", "queued"])] : []),
			));
			const entry = auditEntry(plan);
			if (!entry) continue;
			const metadata = { bulkAction: entry.bulkAction, source: "mcp" };
			if (audit === "each") {
				await Promise.all(part.map(({ row }) => createAuditLog(context.env, { actorUserId: user.id, mailboxId: row.mailboxId, messageId: row.id, action: entry.action, metadata })));
			} else {
				await createAuditLog(context.env, { actorUserId: user.id, mailboxId: part[0].row.mailboxId, action: entry.action, metadata: { ...metadata, messageIds: ids } });
			}
		}
	}
	return failed;
}

/** Loads messages, plans every one with `changeFor`, checks permissions, and only then writes. */
async function changeMessages(context: MailToolContext, ids: string[], changeFor: (row: MessageRow) => LabelChange, beforeWrite?: () => Promise<void>) {
	const { rows, missing } = await loadMessages(context, ids);
	if (!rows.length) throw new MailToolError(`None of these messages were found in the mailboxes this connection may use: ${missing.join(", ")}.`);
	const changes = rows.map((row) => ({ row, change: changeFor(row) }));
	await requireManage(context, changes.filter(({ change }) => isMove(change)).map(({ row }) => row));
	changes.forEach(({ row, change }) => planMessage(row, change));
	await beforeWrite?.();
	// Planned after `beforeWrite`, which may have created the label a change refers to.
	const items = rows.map((row) => ({ row, plan: planMessage(row, changeFor(row)) }));
	const failed = await applyPlans(context, items, "each");
	const results = items.map(({ row, plan }) => ({
		message_id: row.id,
		status: failed.has(row.id) ? "failed" : Object.keys(plan.values).length ? "updated" : "unchanged",
		labels: labelIdsOf(failed.has(row.id) ? row : { ...row, ...plan.values }),
	}));
	return { updated: results.filter((result) => result.status === "updated").length, results, missing };
}

export function moveMessages(context: MailToolContext, ids: string[], to: "ARCHIVE" | "TRASH") {
	return changeMessages(context, ids, () => ({ to, leave: [] }));
}

async function allCustomLabels(context: MailToolContext): Promise<MailLabel[]> {
	return listCustomLabels(context, (await listAllowedMailboxes(context)).map((mailbox) => mailbox.id));
}

const isInMailbox = (label: MailLabel, reference: string, mailboxId: string) =>
	label.mailboxId === mailboxId && (label.id === reference || label.name.toLowerCase() === reference.trim().toLowerCase());

/** Label ids for one mailbox. A label to remove may belong to another message's mailbox; it changes nothing here. */
function labelRefs(labels: MailLabel[], references: string[], mailboxId: string, removing: boolean): string[] {
	return references.flatMap((reference) => {
		const system = systemLabelFrom(reference);
		if (system) return system;
		if (removing && !labels.some((label) => isInMailbox(label, reference, mailboxId)) && labels.some((label) => isInMailbox(label, reference, label.mailboxId))) return [];
		return findCustomLabel(labels, reference, mailboxId).id;
	});
}

export async function modifyMessages(context: MailToolContext, input: { message_ids: string[]; add_label_ids?: string[]; remove_label_ids?: string[] }) {
	const add = input.add_label_ids ?? [];
	const remove = input.remove_label_ids ?? [];
	if (!add.length && !remove.length) throw new MailToolError("Pass add_label_ids, remove_label_ids or both.");
	const labels = await allCustomLabels(context);
	return changeMessages(context, input.message_ids, (row) => resolveLabelChange(labelRefs(labels, add, row.mailboxId!, false), labelRefs(labels, remove, row.mailboxId!, true)));
}

export async function applyLabels(context: MailToolContext, input: { message_ids: string[]; label_names: string[]; create_missing?: boolean }) {
	let labels = await allCustomLabels(context);
	const wanted = new Map<string, { mailboxId: string; name: string }>();
	const created: string[] = [];
	const result = await changeMessages(context, input.message_ids, (row) => {
		const mailboxId = row.mailboxId!;
		const ids = input.label_names.flatMap((reference) => {
			if (!input.create_missing || systemLabelFrom(reference) || labels.some((label) => isInMailbox(label, reference, mailboxId))) return labelRefs(labels, [reference], mailboxId, false);
			const name = labelName(reference);
			const key = `new:${mailboxId}:${name.toLowerCase()}`;
			wanted.set(key, { mailboxId, name });
			return key;
		});
		return resolveLabelChange(ids, []);
	}, async () => {
		const allowed = await listAllowedMailboxes(context);
		for (const { mailboxId, name } of wanted.values()) {
			const { label } = await ensureLabel(context, allowed.find((mailbox) => mailbox.id === mailboxId)!, name);
			created.push(label.name);
		}
		if (wanted.size) labels = await allCustomLabels(context);
	});
	return { ...result, ...(created.length ? { created_labels: created } : {}) };
}

function labelName(value: string): string {
	const name = value.trim();
	// eslint-disable-next-line no-control-regex
	if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw new MailToolError("A label name must be 1 to 80 characters on one line.");
	if (systemLabelFrom(name)) throw new MailToolError(`"${name}" is a built-in label; choose another name.`);
	return name;
}

async function ensureLabel(context: MailToolContext, mailbox: AllowedMailbox, name: string, color: string = DEFAULT_FOLDER_COLOR): Promise<{ label: MailLabel; created: boolean }> {
	if (!mailbox.canManage) throw new MailToolError(`You cannot change labels in ${mailbox.address}.`);
	const existing = async () => (await listCustomLabels(context, [mailbox.id])).find((label) => label.name.toLowerCase() === name.toLowerCase());
	const found = await existing();
	if (found) return { label: found, created: false };
	const db = getDb(context.env);
	const [owner] = await db.select({ userId: mailboxes.userId }).from(mailboxes).where(eq(mailboxes.id, mailbox.id)).limit(1);
	const label = { id: newId("fld"), mailboxId: mailbox.id, name, color };
	try {
		await db.insert(folders).values({ ...label, userId: owner.userId });
	} catch (error) {
		const raced = isUniqueConstraintError(error) ? await existing() : undefined;
		if (!raced) throw error;
		return { label: raced, created: false };
	}
	return { label, created: true };
}

function describeLabel(context: MailToolContext, label: MailLabel, mailbox: AllowedMailbox | undefined) {
	return { label_id: label.id, name: label.name, color: label.color, mailbox: mailbox?.address ?? null, url: labelUrl(context.baseUrl, label) };
}

export async function createLabel(context: MailToolContext, input: { name: string; mailbox?: string; color?: string }) {
	const name = labelName(input.name);
	const color = input.color ? resolveLabelColor(input.color).value : undefined;
	const mailbox = await resolveMailbox(context, input.mailbox);
	const { label, created } = await ensureLabel(context, mailbox, name, color);
	return { created, ...describeLabel(context, label, mailbox) };
}

export async function setLabelColor(context: MailToolContext, input: { label: string; mailbox?: string; color: string }) {
	const color = resolveLabelColor(input.color);
	const allowed = input.mailbox ? [await resolveMailbox(context, input.mailbox)] : await listAllowedMailboxes(context);
	const labels = await listCustomLabels(context, allowed.map((mailbox) => mailbox.id));
	const byId = labels.filter((label) => label.id === input.label);
	const found = byId.length ? byId : labels.filter((label) => isInMailbox(label, input.label, label.mailboxId));
	const addressOf = (label: MailLabel) => allowed.find((mailbox) => mailbox.id === label.mailboxId);
	if (!found.length) throw new MailToolError(`Label "${input.label}" does not exist. Existing labels: ${labels.map((label) => label.name).join(", ") || "none"}.`);
	if (found.length > 1) throw new MailToolError(`Label "${input.label}" exists in several mailboxes: ${found.map((label) => addressOf(label)?.address).join(", ")}. Pass mailbox.`);
	const mailbox = addressOf(found[0]);
	if (!mailbox?.canManage) throw new MailToolError(`You cannot change labels in ${mailbox?.address ?? "this mailbox"}.`);
	await getDb(context.env).update(folders).set({ color: color.value }).where(eq(folders.id, found[0].id));
	return { ...describeLabel(context, { ...found[0], color: color.value }, mailbox), color_name: color.name };
}

/** Rows not at `location` yet. Written without NOT over nullable columns, which would drop rows. */
function elsewhere(location: string): SQL {
	if (location === "INBOX") return or(ne(messages.status, "received"), isNotNull(messages.folderId))!;
	if (location === "ARCHIVE") return ne(messages.status, "archived");
	if (location === "TRASH") return ne(messages.status, "trash");
	return or(ne(messages.status, "received"), isNull(messages.folderId), ne(messages.folderId, location))!;
}

/** Rows at any of `locations`. Together with the rest of a bulk query this may bind 15 parameters; the search uses the other 85. */
function present(locations: string[]): SQL {
	const custom = locations.filter((location) => !isSystemLabel(location));
	const statuses = [...(locations.includes("ARCHIVE") ? ["archived"] : []), ...(locations.includes("TRASH") ? ["trash"] : [])];
	const places = [...(locations.includes("INBOX") ? [isNull(messages.folderId)] : []), ...(custom.length ? [inIds(messages.folderId, custom)] : [])];
	return or(...(places.length ? [and(eq(messages.status, "received"), or(...places))] : []), ...(statuses.length ? [inArray(messages.status, statuses)] : []))!;
}

/**
 * Rows a bulk change still has to touch, the SQL counterpart of `planMessage`. Each row it changes
 * stops matching, so repeated calls finish even when the label has no effect on the search itself.
 */
function pendingCondition(change: LabelChange): SQL {
	const parts: SQL[] = [];
	if (change.read !== undefined) parts.push(eq(messages.read, !change.read));
	if (change.starred !== undefined) parts.push(eq(messages.starred, !change.starred));
	if (change.to === "INBOX") {
		// Sent mail goes back to Sent instead.
		parts.push(or(and(eq(messages.direction, "inbound"), elsewhere("INBOX")), and(eq(messages.direction, "outbound"), ne(messages.status, "sent")))!);
	} else if (change.to) {
		parts.push(elsewhere(change.to));
	} else if (change.leave.length) {
		parts.push(present(change.leave));
	}
	const pending = or(...parts)!;
	if (!isMove(change)) return pending;
	const movable = [
		pending,
		// Leaving Spam trains the filter message by message, which belongs in batch_modify_email.
		notInArray(messages.status, change.to === "TRASH" ? ["draft", "queued"] : ["draft", "queued", "spam"]),
	];
	// Mail that was never delivered can only be archived or trashed, so the rest of the change skips it too.
	if (change.to !== "ARCHIVE" && change.to !== "TRASH") movable.push(or(eq(messages.direction, "inbound"), isNotNull(messages.providerMessageId))!);
	return and(...movable)!;
}

export type BulkInput = { query: string; mailbox?: string; add_labels?: string[]; remove_labels?: string[]; dry_run?: boolean };

export async function bulkLabelMatching(context: MailToolContext, input: BulkInput, cap = BULK_CAP) {
	if (!input.query.trim()) throw new MailToolError("Pass a query that selects the messages.");
	const mailbox = await resolveMailbox(context, input.mailbox);
	const labels = await listCustomLabels(context, [mailbox.id]);
	const add = labelRefs(labels, input.add_labels ?? [], mailbox.id, false);
	const remove = labelRefs(labels, input.remove_labels ?? [], mailbox.id, false);
	if (!add.length && !remove.length) throw new MailToolError("Pass add_labels, remove_labels or both.");
	if ([...add, ...remove].includes("SPAM")) throw new MailToolError("Spam cannot be set in bulk, because each message trains the filter. Use batch_modify_email with message ids.");
	const change = resolveLabelChange(add, remove);
	if (isMove(change) && !mailbox.canManage) throw new MailToolError(`You cannot change messages in ${mailbox.address}.`);

	const db = getDb(context.env);
	const matching = await buildMailSearch(context, { query: input.query, mailboxes: [mailbox] });
	const pending = [...matching, pendingCondition(change)];
	const [{ total: matched }] = await db.select({ total: count() }).from(messages).where(and(...matching));
	const [{ total: toChange }] = await db.select({ total: count() }).from(messages).where(and(...pending));
	const summary = { mailbox: mailbox.address, query: input.query, matched, unchanged: matched - toChange };
	if (input.dry_run) {
		const samples = await db.select({ message_id: messages.id, from: messages.fromAddr, subject: messages.subject, date: messages.createdAt }).from(messages).where(and(...pending)).orderBy(desc(messages.createdAt)).limit(5);
		return { dry_run: true, ...summary, would_change: toChange, samples };
	}

	let changed = 0;
	let cursor = "";
	while (changed < cap) {
		// Ids only go up, so every row is visited once even if a write should not stick.
		const rows = await db.select({
			id: messages.id, mailboxId: messages.mailboxId, status: messages.status, folderId: messages.folderId, read: messages.read, starred: messages.starred,
			snoozedUntil: messages.snoozedUntil, direction: messages.direction, providerMessageId: messages.providerMessageId,
		}).from(messages).where(and(...pending, gt(messages.id, cursor))).orderBy(asc(messages.id)).limit(Math.min(BULK_PAGE, cap - changed));
		if (!rows.length) break;
		cursor = rows[rows.length - 1].id;
		await applyPlans(context, rows.map((row) => ({ row, plan: planMessage(row, change) })), "together");
		changed += rows.length;
	}
	const remaining = Math.max(0, toChange - changed);
	return { ...summary, changed, remaining, ...(remaining ? { note: "Call again with the same arguments to continue." } : {}) };
}

