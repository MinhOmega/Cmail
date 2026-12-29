"use client";

import { useState } from "react";
import { Activity } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Select } from "@/components/ui/select";
import type { McpOverview } from "@/lib/mcp/types";
import { dateTime, displayName } from "./utils";

const outcomes = { success: "mcp.success", error: "webhooks.status.failed", rate_limited: "mcp.rateLimited", revoked: "mcp.revoked" } as const;

export function ActivityLog({ connections, activity }: McpOverview) {
	const { t } = useLanguage();
	const [filter, setFilter] = useState("");
	const names = new Map(connections.map(item => [item.id, item.name]));
	for (const event of activity) {
		if (!names.has(event.connectionId)) names.set(event.connectionId, event.name);
	}
	const selected = names.has(filter) ? filter : "";
	const events = activity.filter(event => !selected || event.connectionId === selected);
	const errors = events.filter(event => event.status === "error").length;
	const calls = events.filter(event => event.status === "success" || event.status === "error").length;
	const limited = events.filter(event => event.status === "rate_limited").length;

	return <section className="space-y-3">
		<div className="flex flex-wrap items-center justify-between gap-3">
			<h2 className="flex items-center gap-2 text-xl font-medium"><Activity className="size-5" aria-hidden="true" />{t("mcp.activity")}</h2>
			{names.size > 0 && <Select aria-label={t("mcp.allConnections")} value={selected}
				onChange={event => setFilter(event.target.value)} containerClassName="bg-white sm:w-60" className="h-9 text-sm">
				<option value="">{t("mcp.allConnections")}</option>
				{Array.from(names, ([id, name]) => <option key={id} value={id}>{displayName(name, id)}</option>)}
			</Select>}
		</div>
		<p className="text-sm text-neutral-500">{t("mcp.activityHint")}</p>
		<div className="overflow-hidden rounded-2xl bg-white">
			{events.length === 0 ? <p className="px-5 py-4 text-sm text-neutral-500">{t("mcp.emptyActivity")}</p> : <>
				<dl className="grid grid-cols-3 divide-x divide-neutral-100 border-b border-neutral-100 py-4">
					{([["mcp.calls", calls], ["mcp.errors", errors], ["mcp.rateLimited", limited]] as const).map(([key, count]) =>
						<div key={key} className="px-3 sm:px-5">
							<dt className="text-xs text-neutral-500">{t(key)}</dt>
							<dd className="mt-1 text-xl font-semibold tabular-nums">{count}</dd>
						</div>)}
				</dl>
				<ol className="divide-y divide-neutral-100">
					{events.map(event => <li key={event.id} className="flex items-center justify-between gap-3 px-4 py-3 text-xs sm:px-5">
						<div className="min-w-0 space-y-1">
							<div className="flex flex-wrap items-center gap-2">
								{event.status !== "revoked" && <code dir="ltr" className="break-all text-sm font-medium">{event.tool}</code>}
								<span className={event.status === "success" ? "text-green-700" : event.status === "revoked" ? "font-medium" : "text-red-600"}>
									{t(outcomes[event.status])}
								</span>
							</div>
							<p className="truncate text-neutral-500"><bdi>{displayName(event.name, event.connectionId)}</bdi></p>
						</div>
						<div className="shrink-0 space-y-1 text-end tabular-nums text-neutral-500">
							<time dateTime={event.createdAt}>{dateTime(event.createdAt)}</time>
							{(event.status === "success" || event.status === "error") && <p>{event.durationMs} ms</p>}
						</div>
					</li>)}
				</ol>
			</>}
		</div>
	</section>;
}
