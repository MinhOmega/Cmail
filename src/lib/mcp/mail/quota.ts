import { and, count, eq, gte, inArray, ne, or } from "drizzle-orm";
import { getDb } from "@/db";
import { domains, messages, outboundJobs } from "@/db/schema";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { AwsError } from "@/lib/aws/client";
import { getAwsConfig } from "@/lib/aws/config";
import { getSesAccount } from "@/lib/aws/ses";
import { cfRequest } from "@/lib/cloudflare-api";
import { CloudflareApiError } from "@/lib/cloudflare-api-error";
import { getSendingQuota } from "@/lib/domains/sending-quota";
import { CLOUD_ATTACHMENT_THRESHOLD_BYTES, getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import { getResendKeyStatus } from "@/lib/email/outbound-provider";
import { hasCloudflareCredentials, isNodeRuntime } from "@/lib/runtime";
import { chunk } from "./context";
import type { AllowedMailbox, MailToolContext } from "./types";
import type { ProviderQuota, SendingProvider, SendingReadiness, Timed } from "./quota-types";

const LOOKUP_TIMEOUT_MS = 6_000;
/** `MAX_RECIPIENTS` in `src/lib/email/send.ts`, counted over to, cc and bcc. */
const MAX_RECIPIENTS = 50;

/** A provider that is slow, down or refuses must not take the rest of the report with it. */
async function timed<T>(what: string, lookup: () => Promise<T>): Promise<Timed<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), LOOKUP_TIMEOUT_MS);
	});
	try {
		return { value: await Promise.race([lookup(), limit]), reason: null };
	} catch (error) {
		if (error instanceof DOMException && error.name === "TimeoutError") return { value: null, reason: `${what} did not answer in time.` };
		const status = error instanceof AwsError || error instanceof CloudflareApiError ? error.status : null;
		const refused = status === 401 || status === 403;
		return { value: null, reason: `${what} ${refused ? "refused the request; the configured credentials may lack read access" : "could not be read"}${status ? ` (HTTP ${status})` : ""}.` };
	} finally {
		clearTimeout(timer);
	}
}

/** Whether mail from each hostname can go out, judged from this installation's settings; nothing is sent or looked up remotely. */
export async function getSendingReadiness(context: MailToolContext, hostnames: string[]): Promise<Map<string, SendingReadiness>> {
	const { env } = context;
	const db = getDb(env);
	const rows = (await Promise.all(chunk([...new Set(hostnames)]).map((group) => db
		.select({ hostname: domains.hostname, provider: domains.sendingProvider, enabled: domains.sendingEnabled })
		.from(domains)
		.where(inArray(domains.hostname, group))))).flat();
	const uses = (provider: SendingProvider) => rows.some((row) => row.provider === provider);
	const [resend, aws] = await Promise.all([uses("resend") ? getResendKeyStatus(env) : null, uses("ses") ? getAwsConfig(env) : null]);
	const mailer = env.EMAIL as unknown as { configured?: boolean } | undefined;
	const readiness = (row: (typeof rows)[number]): SendingReadiness => {
		const { provider } = row;
		if (provider === "resend") return resend?.configured ? { provider, ready: true } : { provider, ready: false, note: "Resend is selected but no API key is configured." };
		if (provider === "ses") return aws ? { provider, ready: true } : { provider, ready: false, note: "Amazon SES is selected but no AWS credentials are configured." };
		if (provider === "cloudflare") {
			if (isNodeRuntime(env)) return mailer?.configured ? { provider, ready: true, note: "Sent by this server, through its own mailer." } : { provider, ready: false, note: "No outgoing mailer is configured on this server." };
			return row.enabled ? { provider, ready: true } : { provider, ready: false, note: "Cloudflare Email Sending is not enabled for this domain yet." };
		}
		return { provider: "none", ready: false, note: "This domain only receives mail. An administrator can choose a sending provider on the Domains page." };
	};
	return new Map(rows.map((row) => [row.hostname.toLowerCase(), readiness(row)]));
}

async function sesQuota(env: CloudflareEnv): Promise<ProviderQuota> {
	const empty = { provider: "ses" as const, limit: null, period: null, used: null, remaining: null };
	const config = await getAwsConfig(env);
	if (!config) return { ...empty, note: "No AWS credentials are configured." };
	const { value: account, reason } = await timed("Amazon SES", () => getSesAccount(config));
	if (!account) return { ...empty, note: reason };
	const state = [
		account.sendingEnabled ? "" : "AWS has paused sending for this account.",
		account.productionAccess ? "" : "The account is in the SES sandbox and reaches verified recipients only.",
	].filter(Boolean).join(" ");
	if (!account.quota) return { ...empty, note: `Amazon SES did not report a sending quota. ${state}`.trim() };
	const { max24Hours, maxPerSecond, sentLast24Hours } = account.quota;
	const limited = max24Hours >= 0;
	return {
		provider: "ses",
		limit: limited ? max24Hours : null,
		period: "rolling 24 hours",
		used: sentLast24Hours,
		remaining: limited ? Math.max(0, max24Hours - sentLast24Hours) : null,
		...(maxPerSecond === null ? {} : { max_per_second: maxPerSecond }),
		...(limited && !state ? {} : { note: `${limited ? "" : "AWS sets no daily limit for this account. "}${state}`.trim() }),
	};
}

type CloudflareSendingLimits = {
	quota: { unit: string; value: number } | null;
	usage: { sent: number; over_quota: boolean; resets_at: string | null } | null;
	recipient_mode?: string;
};

/** Cloudflare's own daily quota: GET /accounts/{account_id}/email/sending/limits. */
async function cloudflareQuota(env: CloudflareEnv): Promise<ProviderQuota> {
	const empty = { provider: "cloudflare" as const, limit: null, period: null, used: null, remaining: null };
	if (isNodeRuntime(env) && process.env.SMTP_URL?.trim()) return { ...empty, note: "Mail goes through this server's own SMTP relay, which reports no quota." };
	if (!hasCloudflareCredentials(env)) return { ...empty, note: "Cloudflare's limit cannot be read because no Cloudflare API token is configured." };
	const { value: limits, reason } = await timed("Cloudflare's sending limit", async () => {
		const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
		let accountId = env.CF_ACCOUNT_ID;
		if (!accountId) {
			const [domain] = await getDb(env).select({ zoneId: domains.zoneId }).from(domains)
				.where(and(eq(domains.sendingProvider, "cloudflare"), ne(domains.zoneId, "manual"))).limit(1);
			if (!domain) return null;
			accountId = (await cfRequest<{ account?: { id?: string } }>(env, `/zones/${encodeURIComponent(domain.zoneId)}`, { signal })).account?.id ?? "";
		}
		return accountId ? cfRequest<CloudflareSendingLimits>(env, `/accounts/${encodeURIComponent(accountId)}/email/sending/limits`, { signal }) : null;
	});
	if (!limits) return { ...empty, note: reason ?? "The Cloudflare account could not be determined." };
	const mode = limits.recipient_mode === "verified_only" ? "This account may send to verified addresses only." : "";
	const limit = limits.quota?.value ?? null;
	const used = limits.usage?.sent ?? null;
	return {
		provider: "cloudflare",
		limit,
		period: limits.quota?.unit ?? null,
		used,
		remaining: limit === null || used === null ? null : Math.max(0, limit - used),
		...(limits.usage?.resets_at ? { resets_at: limits.usage.resets_at } : {}),
		...(limit === null || used === null || mode ? { note: `${limit === null || used === null ? "Cloudflare did not report a complete quota. " : ""}${mode}`.trim() } : {}),
	};
}

/** Resend publishes no limit; its responses may carry how much is used. */
async function resendQuota(env: CloudflareEnv): Promise<ProviderQuota> {
	const empty = { provider: "resend" as const, limit: null, period: null, used: null, remaining: null };
	const { apiKey } = await getResendKeyStatus(env);
	if (!apiKey) return { ...empty, note: "No Resend API key is configured." };
	const { value: headers, reason } = await timed("Resend", async () => {
		const response = await fetch("https://api.resend.com/domains", { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
		await response.body?.cancel();
		return response.headers;
	});
	if (!headers) return { ...empty, note: reason };
	const note = "Resend does not report the plan's limit through its API; it is on Resend's usage page.";
	for (const [name, period] of [["x-resend-daily-quota", "day"], ["x-resend-monthly-quota", "month"]]) {
		const value = headers.get(name)?.trim();
		if (value && /^\d+$/.test(value)) return { ...empty, period, used: Number(value), note };
	}
	return { ...empty, note };
}

function startOfUtcDay(): Date {
	const now = new Date();
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** This user's sends per mailbox: finished today, and whatever is waiting now. */
async function countSends(context: MailToolContext, mailboxes: AllowedMailbox[], since: Date) {
	const rows = (await Promise.all(chunk(mailboxes.map((mailbox) => mailbox.id)).map((ids) => getDb(context.env)
		.select({ mailboxId: messages.mailboxId, status: outboundJobs.status, total: count() })
		.from(outboundJobs)
		.innerJoin(messages, eq(messages.id, outboundJobs.messageId))
		.where(and(
			eq(outboundJobs.userId, context.principal.user.id),
			inArray(messages.mailboxId, ids),
			or(inArray(outboundJobs.status, ["queued", "sending"]), gte(outboundJobs.updatedAt, since)),
		))
		.groupBy(messages.mailboxId, outboundJobs.status)))).flat();
	return (mailboxId: string, ...statuses: string[]) => rows
		.filter((row) => row.mailboxId === mailboxId && statuses.includes(row.status))
		.reduce((total, row) => total + Number(row.total), 0);
}

export async function checkQuota(context: MailToolContext, mailboxes: AllowedMailbox[]) {
	const { env, principal } = context;
	const since = startOfUtcDay();
	const hostname = (mailbox: AllowedMailbox) => mailbox.address.slice(mailbox.address.lastIndexOf("@") + 1);
	const [readiness, sends, maxMb] = await Promise.all([
		getSendingReadiness(context, mailboxes.map(hostname)),
		countSends(context, mailboxes, since),
		getOutboundAttachmentMaxMb(env),
	]);
	const report = {
		counted_since: since.toISOString(),
		mailboxes: mailboxes.map((mailbox) => {
			const sending = readiness.get(hostname(mailbox)) ?? { provider: "none" as const, ready: false };
			return {
				mailbox: mailbox.address,
				can_send: mailbox.canSend && sending.ready,
				provider: sending.provider,
				provider_ready: sending.ready,
				...(mailbox.canSend ? {} : { permission_note: "You may read this mailbox but not send from it." }),
				...(sending.note ? { note: sending.note } : {}),
				your_messages: { sent_today: sends(mailbox.id, "sent"), failed_today: sends(mailbox.id, "failed"), waiting_now: sends(mailbox.id, "queued", "sending") },
			};
		}),
		limits_per_message: {
			recipients: MAX_RECIPIENTS,
			attachments_total_mb: maxMb,
			...([...readiness.values()].some((item) => item.provider === "cloudflare")
				? { cloudflare_note: `Through Cloudflare a message is at most 5 MiB: attachments over ${CLOUD_ATTACHMENT_THRESHOLD_BYTES / 1_000_000} MB, or that no longer fit, are sent as download links.` }
				: {}),
		},
	};
	if (!isPrimaryAdmin(principal.user)) {
		return { ...report, provider_quota: null, provider_quota_note: "Provider limits are shared by the whole installation and shown to its primary administrator only." };
	}
	const db = getDb(env);
	const used = (await db.selectDistinct({ provider: domains.sendingProvider }).from(domains)).map((row) => row.provider);
	const lookups = { cloudflare: cloudflareQuota, resend: resendQuota, ses: sesQuota };
	const [providerQuota, installation] = await Promise.all([
		Promise.all(used.flatMap((provider) => (provider === "none" ? [] : [lookups[provider](env)]))),
		timed("The installation report", () => getSendingQuota(env)),
	]);
	return {
		...report,
		provider_quota: providerQuota,
		installation: installation.value
			? { sent_today: installation.value.sentToday, failed_today: installation.value.failedToday, waiting_now: installation.value.queuedNow, domains: installation.value.domains }
			: null,
		...(installation.reason ? { installation_note: installation.reason } : {}),
	};
}
