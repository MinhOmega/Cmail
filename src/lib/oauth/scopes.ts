import type { TranslationKey } from "@/lib/i18n/types";

/**
 * Every permission an MCP connection can hold, for static MCP keys and OAuth grants alike. Free of
 * server-only imports so the settings and consent pages share it. Administrative scopes are not here:
 * they are never granted over OAuth.
 */
export const MCP_SCOPES = ["mcp:read", "mcp:draft", "mcp:organize", "mcp:request-send", "mcp:send", "mcp:calendar-read", "mcp:calendar-write"] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

export const MCP_SCOPE_OPTIONS: { value: McpScope; labelKey: TranslationKey; descriptionKey: TranslationKey }[] = [
	{ value: "mcp:read", labelKey: "apiKeys.mcpRead.label", descriptionKey: "apiKeys.mcpRead.description" },
	{ value: "mcp:draft", labelKey: "apiKeys.mcpDraft.label", descriptionKey: "apiKeys.mcpDraft.description" },
	{ value: "mcp:organize", labelKey: "apiKeys.mcpOrganize.label", descriptionKey: "apiKeys.mcpOrganize.description" },
	{ value: "mcp:request-send", labelKey: "apiKeys.mcpRequestSend.label", descriptionKey: "apiKeys.mcpRequestSend.description" },
	{ value: "mcp:send", labelKey: "apiKeys.mcpSend.label", descriptionKey: "apiKeys.mcpSend.description" },
	{ value: "mcp:calendar-read", labelKey: "apiKeys.mcpCalendarRead.label", descriptionKey: "apiKeys.mcpCalendarRead.description" },
	{ value: "mcp:calendar-write", labelKey: "apiKeys.mcpCalendarWrite.label", descriptionKey: "apiKeys.mcpCalendarWrite.description" },
];

/** Asks for a refresh token, which every grant gets anyway: accepted, never a permission of its own. */
const OFFLINE_ACCESS = "offline_access";

/** What the authorization server understands; the resource itself only knows `MCP_SCOPES`. */
export const AUTHORIZATION_SCOPES = [...MCP_SCOPES, OFFLINE_ACCESS];

/** The permissions named by a `scope` parameter. */
export function requestedScopes(value: string | null): string[] {
	return (value ?? "").split(" ").filter((scope) => scope && scope !== OFFLINE_ACCESS);
}

export function isMcpScope(value: string): value is McpScope {
	return (MCP_SCOPES as readonly string[]).includes(value);
}

/** Calendar permissions belong to the account; every other one acts on chosen mailboxes. */
export function needsMailbox(scopes: readonly string[]): boolean {
	return scopes.some((scope) => !scope.startsWith("mcp:calendar-"));
}
