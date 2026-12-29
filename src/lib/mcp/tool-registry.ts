import type { CallToolResult, McpServer, ToolAnnotations, ToolCallback } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { recordMcpActivity } from "./activity";
import type { McpPrincipal } from "./types";

type ToolConfig<Schema> = {
	title?: string;
	description: string;
	inputSchema: Schema;
	annotations?: ToolAnnotations;
	_meta?: Record<string, unknown>;
};

// Record only registered tool names after SDK validation. Never buffer responses
// (which can include large attachments), or read untrusted JSON-RPC fields here.
export function monitorTools(server: McpServer, env: CloudflareEnv, principal: McpPrincipal) {
	return {
		registerTool<Schema extends z.ZodObject>(
			name: string,
			config: ToolConfig<Schema>,
			run: (args: z.output<Schema>) => Promise<CallToolResult>,
		) {
			const monitored = async (args: z.output<Schema>) => {
				const start = Date.now();
				let success = false;
				try {
					const result = await run(args);
					success = !result.isError;
					return result;
				} finally {
					await recordMcpActivity(env, principal.user.id, {
						connectionId: principal.keyId, name: principal.connectionName ?? "", source: principal.source,
						tool: name, status: success ? "success" : "error", durationMs: Math.max(0, Date.now() - start),
					});
				}
			};
			// Every Cmail tool supplies an object schema. The SDK also accepts no-argument callbacks.
			return server.registerTool(name, config, monitored as ToolCallback<Schema>);
		},
	};
}

export type ToolRegistry = ReturnType<typeof monitorTools>;
