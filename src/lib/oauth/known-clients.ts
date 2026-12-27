/**
 * What the assistants we support publish at their client metadata URLs. The live document is always
 * tried first; chatgpt.com answers 403 to requests from Workers, and without this copy ChatGPT and
 * Codex could not sign in at all. Keep it equal to the published documents.
 */
export const KNOWN_CLIENT_DOCUMENTS: Record<string, { name: string; redirectUris: string[] }> = {
	"https://chatgpt.com/oauth/client.json": { name: "ChatGPT", redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"] },
	"https://chatgpt.com/oauth/codex/client.json": { name: "Codex", redirectUris: ["http://127.0.0.1/callback", "http://localhost/callback"] },
	"https://claude.ai/oauth/claude-code-client-metadata": { name: "Claude Code", redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"] },
};
