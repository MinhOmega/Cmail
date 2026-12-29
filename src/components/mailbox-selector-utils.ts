import type { MailboxOption } from "./mailbox-provider";

export function getMailboxAddress(mailbox: MailboxOption): string {
	return `${mailbox.localPart}@${mailbox.hostname}`;
}

export function getMailboxName(mailbox: MailboxOption): string {
	return mailbox.displayName ?? mailbox.localPart;
}

export function normalizeInboxSearch(value: string): string {
	return value.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d");
}

/** An alias opens the same inbox and shares its unread count with the primary address. */
export function findInboxes(mailboxes: MailboxOption[], search: string) {
	const query = normalizeInboxSearch(search);
	const matches = (value: string) => normalizeInboxSearch(value).includes(query);
	return mailboxes.flatMap((mailbox) => {
		const primary = getMailboxAddress(mailbox).toLowerCase();
		const aliases = [...new Set(mailbox.senderAddresses?.map((address) => address.toLowerCase()))]
			.filter((address) => address !== primary && (!query || matches(address)));
		if (query && !aliases.length && !matches(primary) && !matches(getMailboxName(mailbox))) return [];
		return [{ mailbox, aliases }];
	});
}

export function getAccountInitial(value: string): string {
	return value.trim().slice(0, 1).toUpperCase() || "M";
}

export function isAdminPath(pathname: string): boolean {
	return (
		pathname === "/admin" ||
		pathname.startsWith("/mailboxes") ||
		pathname.startsWith("/domains") ||
		pathname.startsWith("/api-keys") ||
		pathname.startsWith("/webhooks") ||
		pathname.startsWith("/activity") ||
		pathname.startsWith("/backups")
	);
}
