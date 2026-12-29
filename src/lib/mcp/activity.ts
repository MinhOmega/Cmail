import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDatabase } from "@/db";
import { auditLogs } from "@/db/schema";
import { createAuditLog } from "@/lib/mailboxes/audit";

const action = "mcp.activity";
const metadata = z.object({
	connectionId: z.string().min(1).max(191),
	name: z.string().max(256),
	source: z.enum(["oauth", "key"]),
	tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
	status: z.enum(["success", "error", "rate_limited", "revoked"]),
	durationMs: z.number().int().nonnegative(),
});
type Activity = z.infer<typeof metadata>;
export type McpEvent = Activity & { id: string; createdAt: string };

// Both boundaries explicitly project the metadata. Never store or return arguments,
// error messages, mail content, headers or the credential itself.
export async function recordMcpActivity(env: CloudflareEnv, userId: string, event: Activity) {
	try {
		await createAuditLog(env, { actorUserId: userId, action, metadata: metadata.parse(event) });
	} catch {
		// A tool may have sent mail already. An audit failure must not trigger a retry.
		console.warn("Could not persist MCP activity");
	}
}

export async function recentMcpActivity(db: AppDatabase, userId: string): Promise<McpEvent[]> {
	const rows = await db.select({ id: auditLogs.id, createdAt: auditLogs.createdAt, data: auditLogs.metadata })
		.from(auditLogs).where(and(eq(auditLogs.actorUserId, userId), eq(auditLogs.action, action)))
		.orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)).limit(100);
	return rows.flatMap(({ id, createdAt, data }) => {
		try {
			return [{ id, createdAt: createdAt.toISOString(), ...metadata.parse(JSON.parse(data ?? "")) }];
		} catch {
			return [];
		}
	});
}
