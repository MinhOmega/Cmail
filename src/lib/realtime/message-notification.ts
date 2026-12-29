import type { Message } from "@/hooks/types";
import { getEmailAddressList, parseEmailAddressParts } from "@/lib/email/address";
import { capChars } from "@/lib/email/inbound-limits";
import { canonicalRecipient } from "@/lib/email/recipient-address";
import type { NewMessageNotification } from "./types";

// Keep header values on one line so a spoofed display name cannot add its own recipient line.
function cleanLine(value?: string | null) {
	// eslint-disable-next-line no-control-regex
	return (value ?? "").replace(/[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069]/g, "").trim();
}

export function notificationSender(from: string, fromName?: string | null) {
	const parsed = parseEmailAddressParts(from);
	const address = cleanLine(parsed.address);
	const name = cleanLine(fromName || parsed.name);
	return name && name.toLowerCase() !== address.toLowerCase()
		? `${capChars(name, 80)} <${address}>`
		: address;
}

// Historical messages have headers, not the delivery envelope. Only attribute a
// visible recipient when exactly one To/Cc entry matches this inbox's addresses.
export function notificationHeaderRecipient(message: Pick<Message, "toAddr" | "ccAddr">, addresses: string[]) {
	const owned = new Set(addresses.map(canonicalRecipient));
	const to = getEmailAddressList(message.toAddr);
	const visible = new Set([...to, ...getEmailAddressList(message.ccAddr)]);
	const matches = [...visible].filter((address) =>
		address === cleanLine(address) && !/[<>\s]/.test(address) && owned.has(canonicalRecipient(address)));
	if (matches.length !== 1) return undefined;
	return { address: matches[0], cc: !to.includes(matches[0]) };
}

export function notificationUrl(messageId: string, mailboxId: string) {
	return `/inbox/${encodeURIComponent(messageId)}?mailboxId=${encodeURIComponent(mailboxId)}`;
}

export function messageNotificationContent(event: NewMessageNotification) {
	const inbox = cleanLine(event.mailboxAddress);
	const recipient = cleanLine(event.deliveredAddress) || inbox;
	const routed = inbox && recipient.toLowerCase() !== inbox.toLowerCase();
	const to = routed ? `${recipient} → ${inbox}` : recipient;
	const sender = notificationSender(event.from, event.fromName);
	return {
		title: capChars(cleanLine(event.subject), 180) || "New email",
		body: `${to ? `To ${capChars(to, 510)}\n` : ""}From ${capChars(sender, 340)}`,
		url: notificationUrl(event.messageId, event.mailboxId),
		tag: event.messageId,
	};
}
