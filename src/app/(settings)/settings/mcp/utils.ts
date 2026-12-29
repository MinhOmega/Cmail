import type { TranslationKey } from "@/lib/i18n/types";
import { MCP_SCOPE_OPTIONS } from "@/lib/oauth/scopes";
import { formatUserDate } from "@/lib/time/utils";

export const scopeLabels = new Map<string, TranslationKey>([
	...MCP_SCOPE_OPTIONS.map(option => [option.value, option.labelKey] as const),
	["domains", "adminKeys.perm.domains"], ["accounts", "adminKeys.perm.accounts"],
	["mailboxes", "adminKeys.perm.mailboxes"], ["storage", "adminKeys.perm.storage"],
]);

export function dateTime(value: string) {
	return formatUserDate(value, { dateStyle: "short", timeStyle: "short" });
}

export function displayName(name: string, id: string) {
	return `${name} · #${id.slice(-6)}`;
}
