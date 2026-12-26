import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains, mailboxAliases, mailboxes } from "@/db/schema";
import { CloudflareApiError } from "@/lib/cloudflare-api-error";
import {
	deleteEmailRoutingRuleForAddress,
	ensureEmailRoutingRuleToWorker,
	listEmailRoutingRulesCached,
	rollbackEmailRoutingRuleChanges,
	type EmailRoutingRuleCache,
} from "@/lib/cloudflare-api";
import { normalizeRecipientLocalPart } from "@/lib/email/recipient-address";
import type { MailboxDomainAddressInput } from "./domain-addresses-types";
import type { CfEmailRoutingRuleChange } from "@/lib/cloudflare-api.types";

/** Match explicit owners exactly as inbound routing does, including dotted and +tag variants. */
export async function findAddressConflict(db: AppDatabase, domainId: string, localPart: string) {
	const normalized = normalizeRecipientLocalPart(localPart);
	if (!normalized) return "invalid";
	const [primary, aliases] = await Promise.all([
		db.select({ localPart: mailboxes.localPart }).from(mailboxes).where(eq(mailboxes.domainId, domainId)),
		db.select({ localPart: mailboxAliases.localPart }).from(mailboxAliases).where(eq(mailboxAliases.domainId, domainId)),
	]);
	const matches = (row: { localPart: string }) => normalizeRecipientLocalPart(row.localPart) === normalized;
	if (primary.some(matches)) return "mailbox";
	if (aliases.some(matches)) return "alias";
	return null;
}

export async function getMailboxAliasAddresses(
	db: AppDatabase,
	mailboxId: string,
): Promise<string[]> {
	const aliases = await db
		.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname })
		.from(mailboxAliases)
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(eq(mailboxAliases.mailboxId, mailboxId));
	return aliases.map((alias) => `${alias.localPart}@${alias.hostname}`.toLowerCase());
}

export async function getMailboxDomainAddresses(
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
): Promise<string[]> {
	const [primaryDomain] = await db
		.select({ hostname: domains.hostname, userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, mailbox.domainId))
		.limit(1);
	if (!primaryDomain) return [];

	const primaryAddress = `${mailbox.localPart}@${primaryDomain.hostname}`.toLowerCase();
	const aliasAddresses = await getMailboxAliasAddresses(db, mailbox.id);
	if (!mailbox.useAllDomains) {
		return [...new Set([primaryAddress, ...aliasAddresses])];
	}

	const availableDomains = await db
		.select({ id: domains.id, hostname: domains.hostname })
		.from(domains)
		.where(and(eq(domains.userId, primaryDomain.userId), eq(domains.status, "active")));
	const assignedMailboxes = await db
		.select({ id: mailboxes.id, domainId: mailboxes.domainId, localPart: mailboxes.localPart })
		.from(mailboxes);
	const assignedAliases = await db
		.select({
			mailboxId: mailboxAliases.mailboxId,
			domainId: mailboxAliases.domainId,
			localPart: mailboxAliases.localPart,
		})
		.from(mailboxAliases);
	const normalizedLocalPart = normalizeRecipientLocalPart(mailbox.localPart);
	const assignedDomainIds = new Set(
		[
			...assignedMailboxes.filter(
				(item) => item.id !== mailbox.id && normalizeRecipientLocalPart(item.localPart) === normalizedLocalPart,
			),
			...assignedAliases.filter(
				(item) => item.mailboxId !== mailbox.id && normalizeRecipientLocalPart(item.localPart) === normalizedLocalPart,
			),
		].map((item) => item.domainId),
	);

	return [
		...new Set([
			primaryAddress,
			...availableDomains
				.filter((domain) => domain.id !== mailbox.domainId && !assignedDomainIds.has(domain.id))
				.map((domain) => `${mailbox.localPart}@${domain.hostname}`.toLowerCase()),
			...aliasAddresses,
		]),
	];
}

export async function ensureMailboxDomainRouting(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
	changes?: CfEmailRoutingRuleChange[],
	ruleCache: EmailRoutingRuleCache = new Map(),
): Promise<void> {
	const addresses = await getMailboxDomainAddresses(db, mailbox);
	if (addresses.length === 0) return;
	const [primaryDomain] = await db
		.select({ userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, mailbox.domainId))
		.limit(1);
	if (!primaryDomain) return;
	const availableDomains = await db
		.select({ hostname: domains.hostname, zoneId: domains.zoneId, receivingProvider: domains.receivingProvider })
		.from(domains)
		.where(eq(domains.userId, primaryDomain.userId));
	const domainsByHostname = new Map(availableDomains.map((domain) => [domain.hostname.toLowerCase(), domain]));

	const targets = addresses.flatMap((address) => {
		const hostname = address.slice(address.lastIndexOf("@") + 1);
		const domain = domainsByHostname.get(hostname);
		return domain?.receivingProvider === "cloudflare" && domain.zoneId !== "manual"
			? [{ address, hostname, zoneId: domain.zoneId }]
			: [];
	});

	// Read every selected zone before mutating any. A stale zone or a scoped token
	// must not leave a new rule on the primary domain. Reuse the reads for writes.
	const zones = new Map(targets.map(({ zoneId, hostname }) => [zoneId, hostname]));
	await Promise.all(Array.from(zones, async ([zoneId, hostname]) => {
		try {
			await listEmailRoutingRulesCached(env, zoneId, ruleCache);
		} catch (error) {
			throw routingError(hostname, error);
		}
	}));

	// Account and mailbox creation own their rollback. For standalone settings
	// updates, compensate here after every write (including slow ones) settles.
	const applied = changes ?? [];
	const results = await Promise.allSettled(targets.map(async ({ zoneId, address, hostname }) => {
		try {
			await ensureEmailRoutingRuleToWorker(env, zoneId, address, applied, ruleCache);
		} catch (error) {
			throw routingError(hostname, error);
		}
	}));
	const failure = results.find((result) => result.status === "rejected");
	if (failure) {
		if (!changes) await rollbackEmailRoutingRuleChanges(env, applied);
		throw failure.reason;
	}
}

function routingError(hostname: string, error: unknown) {
	if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) {
		return new Error(
			`Cloudflare denied Email Routing access for ${hostname} (HTTP ${error.status}). Check that the zone is active in your account and the Worker token has Email Routing Rules Edit for this zone.`,
			{ cause: error },
		);
	}
	return error;
}

export async function removeMailboxDomainRouting(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
): Promise<void> {
	const addresses = await getMailboxDomainAddresses(db, mailbox);
	if (addresses.length === 0) return;
	const [primaryDomain] = await db
		.select({ userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, mailbox.domainId))
		.limit(1);
	if (!primaryDomain) return;
	const availableDomains = await db
		.select({ hostname: domains.hostname, zoneId: domains.zoneId })
		.from(domains)
		.where(eq(domains.userId, primaryDomain.userId));
	const domainsByHostname = new Map(availableDomains.map((domain) => [domain.hostname.toLowerCase(), domain]));

	await Promise.all(
		addresses.map(async (address) => {
			const hostname = address.slice(address.lastIndexOf("@") + 1);
			const domain = domainsByHostname.get(hostname);
			if (domain) await deleteEmailRoutingRuleForAddress(env, domain.zoneId, address);
		}),
	);
}
