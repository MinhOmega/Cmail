import type { McpServer } from "@modelcontextprotocol/server";
import { MailToolContentResult, MailToolError } from "./define";
import type { MailToolContent, MailToolContext, MailToolDefinition } from "./types";

/** Mail text came from third parties; say so in the data the model reads, not only in the server instructions. */
function untrusted(value: unknown): unknown {
	return value && typeof value === "object" && !Array.isArray(value) ? { contentTrust: "untrusted_third_party_content", ...value } : value;
}

/** Query text and bound values must not reach the client; everything else thrown here is a sentence written for people. */
export function toolErrorMessage(error: unknown): string {
	if (error instanceof MailToolError) return error.message;
	if (!(error instanceof Error) || !error.message || error.cause || /failed query|sqlite|d1_error|\bselect\b.+\bfrom\b/i.test(error.message)) {
		return "The tool failed unexpectedly. Check the result with a read tool before trying again.";
	}
	return error.message;
}

export function registerMailTools(server: McpServer, context: MailToolContext, tools: MailToolDefinition[]): void {
	const { principal } = context;
	for (const tool of tools) {
		// Tools outside the granted scopes are not offered, so the model never plans around them.
		if (!principal.scopes.includes(tool.scope)) continue;
		server.registerTool(tool.name, {
			title: tool.title,
			description: tool.description,
			inputSchema: tool.inputSchema,
			annotations: { title: tool.title, ...tool.annotations },
			_meta: { securitySchemes: [{ type: "oauth2", scopes: [tool.scope] }] },
		}, async (args: Record<string, unknown>) => {
			const started = Date.now();
			let ok = false;
			try {
				const result = await tool.run(context, args);
				const extra = result instanceof MailToolContentResult ? result : null;
				const value = extra ? extra.value : result;
				const content: MailToolContent[] = [{ type: "text", text: JSON.stringify(tool.scope === "mcp:read" ? untrusted(value) : value) }, ...(extra?.blocks ?? [])];
				ok = true;
				return { content };
			} catch (error) {
				if (!(error instanceof MailToolError)) console.error("MCP tool failed", tool.name, error);
				return { content: [{ type: "text" as const, text: JSON.stringify({ error: toolErrorMessage(error) }) }], isError: true };
			} finally {
				console.info(JSON.stringify({ audit: "mcp", tool: tool.name, userId: principal.user.id, keyId: principal.keyId, mailbox: args.mailbox ?? args.from, ok, ms: Date.now() - started }));
			}
		});
	}
}
