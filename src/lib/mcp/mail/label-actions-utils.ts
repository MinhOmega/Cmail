import { FOLDER_COLOR_OPTIONS } from "@/lib/folders/colors";
import type { FolderColor } from "@/lib/folders/types";
import { MailToolError } from "./define";
import { isSystemLabel, SYSTEM_LABELS } from "./labels";
import type { LabelChange, MailLocation, MessagePlan, MessageState, MessageValues } from "./label-actions-types";

const STATUS_LOCATIONS: Record<string, MailLocation> = { sent: "SENT", draft: "DRAFT", queued: "SCHEDULED", archived: "ARCHIVE", spam: "SPAM", trash: "TRASH" };
const LOCATION_STATUS: Record<MailLocation, string> = { INBOX: "received", SENT: "sent", ARCHIVE: "archived", SPAM: "spam", TRASH: "trash" };
const FIXED = ["SENT", "DRAFT", "SCHEDULED"];

export function locationOf(row: Pick<MessageState, "status" | "folderId">): MailLocation {
	return row.status === "received" ? row.folderId ?? "INBOX" : STATUS_LOCATIONS[row.status] ?? "FAILED";
}

/** What adding and removing labels means for a message. Takes system label ids and folder ids. */
export function resolveLabelChange(add: string[], remove: string[]): LabelChange {
	const fixed = [...add, ...remove].find((label) => FIXED.includes(label));
	if (fixed) throw new MailToolError(`${fixed} says what a message is and cannot be added or removed.`);
	const both = add.find((label) => remove.includes(label));
	if (both) throw new MailToolError(`The same label is both added and removed: ${both}.`);
	const isFlag = (label: string) => label === "UNREAD" || label === "STARRED";
	const places = [...new Set(add.filter((label) => !isFlag(label)))];
	if (places.length > 1) {
		throw new MailToolError(places.filter((label) => !isSystemLabel(label)).length > 1
			? "In Cmail a label is a folder and a message can be in only one, so two custom labels cannot be put on the same message. Choose one. Nothing was changed."
			: `A message can be in only one place, but ${places.map((label) => (isSystemLabel(label) ? SYSTEM_LABELS[label] : "a custom label")).join(" and ")} were asked for. Choose one. Nothing was changed.`);
	}
	return {
		...(add.includes("UNREAD") ? { read: false } : remove.includes("UNREAD") ? { read: true } : {}),
		...(add.includes("STARRED") ? { starred: true } : remove.includes("STARRED") ? { starred: false } : {}),
		to: places[0] ?? null,
		leave: remove.filter((label) => !isFlag(label)),
	};
}

export function isMove(change: LabelChange): boolean {
	return !!change.to || change.leave.length > 0;
}

/** The new state of one message, or an error saying why it cannot be moved there. */
export function planMessage(row: MessageState, change: LabelChange): MessagePlan {
	const values: MessageValues = {};
	if (change.read !== undefined && change.read !== row.read) values.read = change.read;
	if (change.starred !== undefined && change.starred !== row.starred) values.starred = change.starred;
	const plan: MessagePlan = { values, target: null, feedback: null };

	const at = locationOf(row);
	let target = change.to;
	if (!target && change.leave.includes(at)) target = change.leave.includes("INBOX") ? "ARCHIVE" : "INBOX";
	if (!target) return plan;
	if (at === "DRAFT") throw new MailToolError(`Message ${row.id} is a draft and cannot be moved. Use delete_draft to remove it.`);
	if (at === "SCHEDULED") throw new MailToolError(`Message ${row.id} is waiting to be sent and cannot be moved.`);
	if (row.direction === "outbound") {
		if (target === "SPAM") throw new MailToolError(`Message ${row.id} was sent by the user; only received mail can be marked as spam.`);
		if (target === "INBOX") target = "SENT";
		// Trash also holds drafts, and Sent holds failed mail; neither may start to look delivered.
		if (!row.providerMessageId && target !== "TRASH" && target !== "ARCHIVE") throw new MailToolError(`Message ${row.id} was never delivered, so it can only be archived or moved to Trash.`);
	}
	if (target === at && !(target === "INBOX" && row.snoozedUntil)) return plan;
	plan.target = target;
	values.status = LOCATION_STATUS[target] ?? "received";
	values.folderId = LOCATION_STATUS[target] ? null : target;
	if (target === "INBOX") values.snoozedUntil = null;
	if (target === "SPAM") plan.feedback = "spam";
	else if (at === "SPAM" && target !== "TRASH" && row.direction === "inbound") plan.feedback = "ham";
	return plan;
}

function channels(hex: string): number[] {
	return [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
}

/** The label colour meant by a name or the nearest one to a hex value. */
export function resolveLabelColor(input: string): { value: FolderColor; name: string } {
	const wanted = input.trim().toLowerCase();
	const named = FOLDER_COLOR_OPTIONS.find((option) => option.label.toLowerCase() === wanted);
	if (named) return { value: named.value, name: named.label };
	const short = wanted.match(/^#?([0-9a-f])([0-9a-f])([0-9a-f])$/);
	const hex = short ? `#${short.slice(1).map((digit) => digit + digit).join("")}` : `#${wanted.replace(/^#/, "")}`;
	if (!/^#[0-9a-f]{6}$/.test(hex)) {
		throw new MailToolError(`"${input}" is not a label colour. Choose one of: ${FOLDER_COLOR_OPTIONS.map((option) => `${option.label} (${option.value})`).join(", ")}.`);
	}
	const target = channels(hex);
	const distance = (value: string) => channels(value).reduce((sum, channel, index) => sum + (channel - target[index]) ** 2, 0);
	const nearest = FOLDER_COLOR_OPTIONS.reduce((best, option) => (distance(option.value) < distance(best.value) ? option : best));
	return { value: nearest.value, name: nearest.label };
}
