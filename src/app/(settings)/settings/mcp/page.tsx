"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { Bot, KeyRound, RefreshCw, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCurrentUser } from "@/hooks/use-current-user";
import { authFetch } from "@/lib/auth/client";
import type { McpConnection, McpOverview } from "@/lib/mcp/types";
import { isMcpScope, needsMailbox } from "@/lib/oauth/scopes";
import { formatUserDate } from "@/lib/time/utils";
import { ActivityLog } from "./activity-log";
import { dateTime, displayName, scopeLabels } from "./utils";

const endpoint = "/api/mcp/connections";
const states = { active: "accounts.status.active", pending: "webhooks.status.pending", expired: "mcp.expired" } as const;

function Connection({ item, onRevoke }: { item: McpConnection; onRevoke: () => void }) {
	const { t } = useLanguage();
	const { mailboxes } = useSelectedMailbox();
	const Icon = item.source === "oauth" ? Bot : KeyRound;
	const addresses = item.mailboxIds.map(id => {
		const box = mailboxes.find(mailbox => mailbox.id === id);
		return box ? `${box.localPart}@${box.hostname}` : id;
	});
	return <li className="space-y-3 p-4 sm:px-5">
		<div className="flex items-center gap-3">
			<span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700">
				<Icon className="size-5" aria-hidden="true" />
			</span>
			<div className="min-w-0 flex-1">
				<h2 className="text-sm font-semibold [overflow-wrap:anywhere]"><bdi>{item.name}</bdi></h2>
				<div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-neutral-500">
					<span>{item.source === "oauth" ? "OAuth" : t("agentAdmin.apiKey")}</span>
					<code dir="ltr">#{item.id.slice(-6)}</code>
					<span className={item.status === "active" ? "text-green-700" : "text-amber-700"}>{t(states[item.status])}</span>
				</div>
			</div>
			<Button size="sm" variant="outline" onClick={onRevoke}>
				<Trash2 className="hidden size-4 sm:block" aria-hidden="true" />{t("common.revoke")}
			</Button>
		</div>
		<div className="space-y-2 text-xs sm:ps-[52px]">
			<div className="flex flex-wrap gap-1.5">{item.scopes.map(scope => {
				const label = scopeLabels.get(scope);
				return <span key={scope} className="rounded-md bg-neutral-100 px-2 py-1 font-medium">{label ? t(label) : scope}</span>;
			})}</div>
			{needsMailbox(item.scopes.filter(isMcpScope)) && <p className="text-neutral-700 [overflow-wrap:anywhere]">
				{t("apiKeys.mailboxesLabel", { list: addresses.join(", ") || t("common.none") })}
			</p>}
			<p className="leading-5 text-neutral-500">
				{t("apiKeys.createdOn", { date: formatUserDate(item.createdAt, { dateStyle: "short" }) })} · {item.lastUsedAt
					? t("apiKeys.lastUsed", { date: dateTime(item.lastUsedAt) }) : t("apiKeys.neverUsed")}
				{item.expiresAt && <> · {t("mcp.expires", { date: dateTime(item.expiresAt) })}</>}
			</p>
		</div>
	</li>;
}

function Connections({ userId }: { userId: string }) {
	const { t } = useLanguage();
	const client = useQueryClient();
	const [target, setTarget] = useState<McpConnection | null>(null);
	const queryKey = ["mcp-connections", userId];
	const overview = useQuery({
		queryKey,
		async queryFn({ signal }): Promise<McpOverview> {
			const response = await authFetch(endpoint, { cache: "no-store", signal });
			if (!response.ok) throw new Error("Could not load connections");
			return response.json();
		},
		gcTime: 0, staleTime: 0, retry: false, refetchOnMount: "always", refetchOnWindowFocus: true,
		refetchOnReconnect: true, refetchInterval: 30_000,
	});
	const revoke = useMutation({
		async mutationFn(id: string) {
			const response = await authFetch(`${endpoint}?id=${encodeURIComponent(id)}`, { method: "DELETE" });
			if (!response.ok && response.status !== 404) throw new Error("Could not revoke connection");
		},
		async onSuccess(_, id) {
			await client.cancelQueries({ queryKey });
			client.setQueryData<McpOverview>(queryKey, data => data && {
				...data, connections: data.connections.filter(item => item.id !== id),
			});
			setTarget(null);
			client.removeQueries({ queryKey: ["admin-api-keys"], type: "inactive" });
			await client.invalidateQueries({ queryKey });
		},
	});

	return <div className="space-y-8">
		<section className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h1 className="text-2xl font-medium">{t("mcp.connections")}</h1>
				<div className="flex items-center gap-2">
					<Button asChild variant="ghost" size="sm"><Link href="/settings/api-keys"><KeyRound className="size-4" />{t("apiKeys.title")}</Link></Button>
					<Button variant="outline" size="sm" disabled={overview.isFetching} onClick={() => void overview.refetch()}>
						<RefreshCw className={`size-4 ${overview.isFetching ? "animate-spin" : ""}`} />{t("mcp.refresh")}
					</Button>
				</div>
			</div>
			<p className="text-sm text-neutral-500">{t("mcp.connectionsHint")}</p>
			{overview.isError && <p role="alert" className="text-sm text-red-600">{t("connectedApps.loadFailed")}</p>}
			{overview.isPending && <SectionRowSkeleton />}
			{overview.data && (overview.data.connections.length === 0
				? <p className="rounded-2xl bg-white px-5 py-4 text-sm text-neutral-500">{t("mcp.noConnections")}</p>
				: <ul className="divide-y divide-neutral-100 rounded-2xl bg-white">
					{overview.data.connections.map(item => <Connection key={item.id} item={item} onRevoke={() => {
						revoke.reset();
						setTarget(item);
					}} />)}
				</ul>)}
		</section>
		{overview.data && <ActivityLog {...overview.data} />}
		<Dialog open={!!target} onOpenChange={open => { if (!open && !revoke.isPending) setTarget(null); }}>
			{target && <DialogContent className="max-h-[calc(100dvh-4rem)] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{t("common.revoke")}</DialogTitle>
					<DialogDescription className="[overflow-wrap:anywhere]">
						{t(target.source === "oauth" ? "connectedApps.revokeConfirm" : "apiKeys.revokeConfirm", { name: displayName(target.name, target.id) })}
					</DialogDescription>
				</DialogHeader>
				{revoke.isError && <p role="alert" className="mb-4 text-sm text-red-600">{t("connectedApps.revokeFailed")}</p>}
				<div className="flex flex-wrap justify-end gap-2">
					<Button variant="outline" disabled={revoke.isPending} onClick={() => setTarget(null)}>{t("common.cancel")}</Button>
					<Button variant="destructive" disabled={revoke.isPending} onClick={() => revoke.mutate(target.id)}>
						{revoke.isPending ? t("common.revoking") : t("common.revoke")}
					</Button>
				</div>
			</DialogContent>}
		</Dialog>
	</div>;
}

export default function McpSettingsPage() {
	const user = useCurrentUser();
	return user ? <Connections key={user.id} userId={user.id} /> : <SectionRowSkeleton />;
}
