"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, Bot, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { List, ListRow } from "@/components/ui/list";
import { MCP_SCOPE_OPTIONS } from "@/lib/oauth/scopes";
import { formatUserDate } from "@/lib/time/utils";
import type { ConnectedAppItem } from "./connected-apps-types";
import { loadConnectedApps, revokeConnectedApp } from "./connected-apps-utils";

export function ConnectedAppsSettings() {
	const { t } = useLanguage();
	const { mailboxes } = useSelectedMailbox();
	const [apps, setApps] = useState<ConnectedAppItem[] | null>(null);
	const [error, setError] = useState<"connectedApps.loadFailed" | "connectedApps.revokeFailed" | null>(null);
	const [revokingId, setRevokingId] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		loadConnectedApps().then((items) => { if (!cancelled) setApps(items); }).catch(() => { if (!cancelled) setError("connectedApps.loadFailed"); });
		return () => { cancelled = true; };
	}, []);

	async function revoke(app: ConnectedAppItem) {
		if (!window.confirm(t("connectedApps.revokeConfirm", { name: app.name }))) return;
		setRevokingId(app.id);
		setError(null);
		try {
			await revokeConnectedApp(app.id);
			setApps((current) => current?.filter((item) => item.id !== app.id) ?? null);
		} catch {
			setError("connectedApps.revokeFailed");
		} finally { setRevokingId(null); }
	}

	const addresses = (ids: string[]) => ids.map((id) => { const mailbox = mailboxes.find((item) => item.id === id); return mailbox ? `${mailbox.localPart}@${mailbox.hostname}` : id; }).join(", ") || t("common.none");

	return <section className="space-y-3">
		<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
			<h2 className="text-xl font-medium">{t("connectedApps.title")}</h2>
			<Link href="/settings/mcp" className="inline-flex items-center gap-2 rounded-lg py-1.5 text-sm font-medium text-blue-700 hover:underline">
				{t("mcp.connections")}
				<ArrowRight aria-hidden="true" className="size-4 shrink-0 rtl:rotate-180" />
			</Link>
		</div>
		<p className="text-sm text-neutral-500">{t("connectedApps.description")}</p>
		{error && <p role="alert" className="text-sm text-red-600">{t(error)}</p>}
		{!apps && !error && <SectionRowSkeleton />}
		{apps?.length === 0 && <p className="rounded-2xl bg-white px-5 py-4 text-sm text-neutral-500">{t("connectedApps.none")}</p>}
		<List>
			{(apps ?? []).map((app) => <ListRow key={app.id} className="px-5 py-4">
				<span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700"><Bot className="h-5 w-5" /></span>
				<span className="min-w-0 flex-1 space-y-2">
					<strong className="block truncate text-sm font-semibold text-neutral-900"><bdi>{app.name}</bdi></strong>
					<span className="block truncate text-sm text-neutral-500">{t("apiKeys.createdOn", { date: formatUserDate(app.createdAt, { dateStyle: "short" }) })} · {app.lastUsedAt ? t("apiKeys.lastUsed", { date: formatUserDate(app.lastUsedAt, { dateStyle: "short" }) }) : t("apiKeys.neverUsed")}</span>
					<span className="flex flex-wrap gap-1">{MCP_SCOPE_OPTIONS.filter((option) => app.scopes.includes(option.value)).map((option) => <Badge key={option.value} variant="outline">{t(option.labelKey)}</Badge>)}</span>
					<span className="block text-xs text-neutral-500">{t("apiKeys.mailboxesLabel", { list: addresses(app.mailboxIds) })}</span>
				</span>
				<Button type="button" size="sm" variant="outline" disabled={revokingId === app.id} onClick={() => void revoke(app)}><Trash2 className="h-4 w-4" />{revokingId === app.id ? t("common.revoking") : t("common.revoke")}</Button>
			</ListRow>)}
		</List>
	</section>;
}
