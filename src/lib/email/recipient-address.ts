import { parseAddress } from "@/lib/utils";
import type { ParsedRecipientAddress } from "./recipient-address-types";

export function normalizeRecipientLocalPart(localPart: string): string {
	const [baseLocalPart] = localPart.split("+", 1);
	return baseLocalPart
		.replaceAll(".", "")
		.toLowerCase();
}

/** The form in which two addresses reach the same mailbox: without dots, a +tag or letter case. */
export function canonicalRecipient(address: string): string {
	const parsed = parseAddress(address);
	return parsed ? `${normalizeRecipientLocalPart(parsed.local)}@${parsed.domain.toLowerCase()}` : address.toLowerCase();
}

export function parseRecipientAddress(address: string): ParsedRecipientAddress | null {
	const parsed = parseAddress(address);
	if (!parsed) return null;

	const localPart = normalizeRecipientLocalPart(parsed.local);
	if (!localPart) return null;

	return {
		original: address,
		localPart,
		domain: parsed.domain,
		normalizedAddress: `${localPart}@${parsed.domain}`,
	};
}
