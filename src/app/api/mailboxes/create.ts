import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { AppDatabase } from "@/db";
import { mailboxes } from "@/db/schema";
import { rollbackEmailRoutingRuleChanges } from "@/lib/cloudflare-api";
import type { CfEmailRoutingRuleChange } from "@/lib/cloudflare-api.types";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { ensureMailboxDomainRouting, findAddressConflict } from "@/lib/mailboxes/domain-addresses";
import type { CreateMailboxInput } from "./types";

/** Called after the dashboard or admin API has authorized the owner and domain. */
export async function createMailboxResponse(
	env: CloudflareEnv,
	db: AppDatabase,
	input: CreateMailboxInput,
	status: 200 | 201,
) {
	const { domainId, domain, localPart, ownerUserId, displayName, type, useAllDomains } = input;
	if (domain.status === "error") {
		return NextResponse.json({
			error: `The domain ${domain.hostname} is unavailable. Check its configuration in Domains or choose another domain.`,
		}, { status: 409 });
	}
	const conflict = await findAddressConflict(db, domainId, localPart);
	if (conflict === "invalid") return NextResponse.json({ error: "Enter a valid mailbox username" }, { status: 400 });
	if (conflict === "mailbox") return NextResponse.json({ error: "Mailbox already exists" }, { status: 409 });
	if (conflict === "alias") return NextResponse.json({ error: "An alias already uses this address" }, { status: 409 });

	const id = newId("mbx");
	const mailbox = { id, userId: ownerUserId, domainId, localPart, displayName, type, useAllDomains };
	try {
		await db.insert(mailboxes).values(mailbox);
	} catch (error) {
		if (isUniqueConstraintError(error)) return NextResponse.json({ error: "Mailbox already exists" }, { status: 409 });
		throw error;
	}

	const changes: CfEmailRoutingRuleChange[] = [];
	try {
		await ensureMailboxDomainRouting(env, db, mailbox, changes);
	} catch (error) {
		// All routing requests have settled. Only revert changes made by this attempt.
		const cleanup = await Promise.allSettled([
			rollbackEmailRoutingRuleChanges(env, changes),
			db.delete(mailboxes).where(eq(mailboxes.id, id)),
		]);
		if (cleanup.some((result) => result.status === "rejected")) {
			return NextResponse.json({
				error: "Mailbox creation failed and cleanup could not finish. Check the mailbox and Cloudflare routing before retrying.",
			}, { status: 502 });
		}
		const message = error instanceof Error ? error.message : "Failed to create Cloudflare routing rule";
		return NextResponse.json({ error: message }, { status: 502 });
	}

	return NextResponse.json({ id, address: `${localPart}@${domain.hostname}`, type }, { status });
}
