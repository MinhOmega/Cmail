import { NextResponse } from "next/server";
import { assertPrimaryAdmin } from "@/lib/auth/admin";
import { requireUser } from "@/lib/auth/cookies";
import { restoreDatabaseRecords } from "@/lib/backups/export";
import { getEnv } from "@/lib/cloudflare";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { isExternalDatabase } from "@/db/external";
import { isNodeRuntime } from "@/lib/runtime";

// Use the lower D1 budget so restores also fit Workers Free.
const D1_QUERIES_PER_INVOCATION = 1000;

export async function POST(request: Request) {
	const env = getEnv();
	try {
		const user = await requireUser(env, request);
		assertPrimaryAdmin(user);
		const form = await request.formData();
		const file = form.get("backup");
		if (!(file instanceof File)) return NextResponse.json({ error: "Choose a backup file" }, { status: 400 });
		const { safetyBackupKey } = await restoreDatabaseRecords(env.DB, await file.arrayBuffer(), {
			bucket: env.BUCKET,
			maxQueries: isExternalDatabase(env.DB) || isNodeRuntime(env) ? undefined : D1_QUERIES_PER_INVOCATION,
		});
		// The previous actor may not exist in the restored data. Keep its id in metadata.
		await createAuditLog(env, { action: "backup.restored", metadata: { safetyBackupKey, actorUserId: user.id } }).catch((error) => console.error("Restore audit entry failed", { error, safetyBackupKey }));
		return NextResponse.json({ ok: true, safetyBackupKey });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to restore backup";
		return NextResponse.json({ error: message }, { status: 400 });
	}
}
