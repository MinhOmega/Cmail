"use client";

import { useState } from "react";
import { AlertTriangle, Info, ShieldCheck } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { MCP_SCOPE_OPTIONS, needsMailbox, type McpScope } from "@/lib/oauth/scopes";
import type { ConsentDecision, ConsentProps } from "./types";
import { submitDecision } from "./utils";

const toggled = <T,>(items: T[], item: T, on: boolean) => (on ? [...items, item] : items.filter((value) => value !== item));

export function ConsentClient({ query, clientName, resource, redirectHost, loopback, known, account, switchAccountPath, scopes, mailboxes }: ConsentProps) {
	const { t } = useLanguage();
	// Sending without review is never preselected, and an unknown site starts with nothing at all. Mailboxes
	// are always the user's own choice: a known callback does not prove who started the connection.
	const [allowed, setAllowed] = useState<McpScope[]>(() => (known ? scopes.filter((scope) => scope !== "mcp:send") : []));
	const [mailboxIds, setMailboxIds] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const missingMailbox = needsMailbox(allowed) && mailboxIds.length === 0;
	const allMailboxes = mailboxIds.length === mailboxes.length;
	const options = MCP_SCOPE_OPTIONS.filter((option) => scopes.includes(option.value));

	async function decide(decision: ConsentDecision["decision"]) {
		setBusy(true);
		setFailed(false);
		const done = await submitDecision({ query, accountId: account.id, decision, scopes: allowed, mailboxIds }).catch(() => false);
		// On success the browser is already leaving; the buttons stay disabled.
		if (done) return;
		setFailed(true);
		setBusy(false);
	}

	const scopeToggle = (option: (typeof options)[number]) => (
		<label key={option.value} className="flex items-start gap-3 text-sm">
			<Checkbox className="mt-0.5" checked={allowed.includes(option.value)} onChange={(event) => setAllowed(toggled(allowed, option.value, event.target.checked))} />
			<span><strong>{t(option.labelKey)}</strong><span className="block text-neutral-500">{t(option.descriptionKey)}</span></span>
		</label>
	);
	const send = options.find((option) => option.value === "mcp:send");

	return (
		<AuthShell icon={ShieldCheck} title={t("oauth.title")} description={t("oauth.description")}>
			<div className="space-y-6">
				<div className="space-y-1 rounded-2xl border border-neutral-200 px-4 py-3 text-sm">
					<p className="break-words text-base font-semibold text-neutral-900"><bdi>{clientName}</bdi></p>
					<p className="text-neutral-500">{t("oauth.selfDeclared")}</p>
					<p className="break-words text-neutral-700">{t(loopback ? "oauth.returnToComputer" : "oauth.returnTo", { host: redirectHost })}</p>
				</div>
				<p className="flex gap-3 rounded-2xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
					<Info className="mt-0.5 h-4 w-4 shrink-0" />
					<span className="min-w-0 break-words">{t("oauth.onlyIfYou", { url: resource })}</span>
				</p>
				{!known && (
					<p role="alert" className="flex gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
						<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
						<span className="min-w-0 break-words">{t("oauth.unverified", { host: redirectHost })}</span>
					</p>
				)}
				<div className="flex flex-wrap items-center justify-between gap-2 text-sm">
					<span className="min-w-0 break-words text-neutral-700">{t("oauth.signedInAs", { email: account.email })}</span>
					<a href={switchAccountPath} className="font-medium text-blue-600 hover:underline">{t("oauth.switchAccount")}</a>
				</div>
				<fieldset className="space-y-3" disabled={busy}>
					<legend className="mb-3 text-sm font-medium">{t("apiKeys.permissions")}</legend>
					{options.filter((option) => option !== send).map(scopeToggle)}
				</fieldset>
				{send && <fieldset className="rounded-2xl border border-amber-200 bg-amber-50/50 px-4 py-3" disabled={busy}>{scopeToggle(send)}</fieldset>}
				<fieldset className="space-y-3" disabled={busy}>
					<legend className="mb-3 text-sm font-medium">{t("apiKeys.allowedMailboxes")}</legend>
					{mailboxes.length === 0 && <p className="text-sm text-neutral-500">{t("apiKeys.noMailboxes")}</p>}
					{mailboxes.length > 1 && (
						<button type="button" className="text-sm font-medium text-blue-600 hover:underline" onClick={() => setMailboxIds(allMailboxes ? [] : mailboxes.map((mailbox) => mailbox.id))}>
							{t(allMailboxes ? "common.clearSelection" : "drive.selectAll")}
						</button>
					)}
					<div className="max-h-56 space-y-3 overflow-y-auto">
						{mailboxes.map((mailbox) => (
							<label key={mailbox.id} className="flex items-center gap-3 text-sm">
								<Checkbox checked={mailboxIds.includes(mailbox.id)} onChange={(event) => setMailboxIds(toggled(mailboxIds, mailbox.id, event.target.checked))} />
								<span className="min-w-0 break-all">{mailbox.address}</span>
							</label>
						))}
					</div>
					<p className="text-xs text-neutral-500">{t(missingMailbox ? "oauth.needsMailbox" : "apiKeys.aliasHint")}</p>
				</fieldset>
				{failed && <p role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">{t("oauth.failed")}</p>}
				<div className="flex flex-col gap-3 sm:flex-row-reverse">
					<Button type="button" className="h-11 flex-1 rounded-full px-6" disabled={busy || !allowed.length || missingMailbox} onClick={() => void decide("approve")}>{busy ? t("common.pleaseWait") : t("oauth.allow")}</Button>
					<Button type="button" variant="outline" className="h-11 flex-1 rounded-full px-6" disabled={busy} onClick={() => void decide("deny")}>{t("oauth.deny")}</Button>
				</div>
			</div>
		</AuthShell>
	);
}
