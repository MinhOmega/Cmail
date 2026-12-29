"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Bell, ChevronLeft, ChevronRight, Inbox, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { getMailboxAddress } from "@/components/mailbox-selector-utils";
import { MailNotificationDetails } from "@/components/mail-notification-details";
import { useDismissible } from "@/components/use-dismissible";
import type { MessageListResponse } from "@/hooks/types";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { getMessageQueryParams } from "@/hooks/utils";
import { authFetch } from "@/lib/auth/client";
import { notificationHeaderRecipient, notificationUrl } from "@/lib/realtime/message-notification";

const PAGE_SIZE = 20;
const ICON_BUTTON = "flex h-8 w-8 items-center justify-center rounded-full text-neutral-600 hover:bg-neutral-100 disabled:opacity-40";

function UnreadNotifications({ onClose }: { onClose: () => void }) {
	const { t } = useLanguage();
	const { mailboxes } = useSelectedMailbox();
	const [offset, setOffset] = useState(0);

	// Read the current user's unread mail on demand. Avoid storing notification previews on disk.
	const { data, isPending, isError, refetch } = useQuery({
		queryKey: ["unread-notifications", mailboxes.map((mailbox) => mailbox.id), offset],
		gcTime: 0,
		retry: false,
		refetchOnMount: "always",
		queryFn: async ({ signal }) => {
			const params = getMessageQueryParams("inbox", null, { read: "unread", limit: PAGE_SIZE, offset });
			const response = await authFetch(`/api/messages?${params}`, { signal, cache: "no-store" });
			if (!response.ok) throw new Error("Unable to load unread mail");
			return await response.json() as MessageListResponse;
		},
	});

	useEffect(() => {
		let timer: number | undefined;
		function refresh() {
			window.clearTimeout(timer);
			timer = window.setTimeout(() => { void refetch(); }, 150);
		}
		window.addEventListener("cmail:messages-changed", refresh);
		window.addEventListener("cmail:message-counts-changed", refresh);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("cmail:messages-changed", refresh);
			window.removeEventListener("cmail:message-counts-changed", refresh);
		};
	}, [refetch]);

	if (isPending) return <p role="status" className="p-6 text-center text-sm text-neutral-500">{t("common.loading")}</p>;
	if (isError) return (
		<div role="alert" className="p-6 text-center text-sm text-neutral-600">
			{t("routing.requestFailed")}
			<button type="button" className="ms-3 font-medium text-blue-700" onClick={() => void refetch()}>{t("agent.panel.retry")}</button>
		</div>
	);

	const total = data.total ?? 0;
	const items = (data.messages ?? []).flatMap((message) => {
		const mailbox = mailboxes.find((item) => item.id === message.mailboxId);
		if (!mailbox) return [];
		const address = getMailboxAddress(mailbox);
		const headerRecipient = notificationHeaderRecipient(message, [address, ...(mailbox.senderAddresses ?? [])]);
		return [{ message, mailbox, address, headerRecipient }];
	});
	if (!items.length) return (
		<div className="flex flex-col items-center gap-2 p-8 text-neutral-500">
			<Inbox className="h-6 w-6" aria-hidden />
			{t("folder.empty.inbox")}
			{offset > 0 && (
				<button type="button" className="text-sm font-medium text-blue-700" onClick={() => setOffset(offset - PAGE_SIZE)}>
					{t("list.previousPage")}
				</button>
			)}
		</div>
	);

	return (
		<>
			<ul key={offset} className="min-h-0 divide-y divide-neutral-100 overflow-y-auto overscroll-contain">
				{items.map(({ message, mailbox, address, headerRecipient }) => (
					<li key={message.id}>
						<Link
							href={notificationUrl(message.id, mailbox.id)}
							prefetch={false}
							onClick={onClose}
							className="block px-5 py-3 hover:bg-blue-50 focus-visible:bg-blue-50 focus-visible:outline-offset-[-2px]"
						>
							<MailNotificationDetails
								mailboxAddress={address}
								headerRecipient={headerRecipient}
								mailboxName={mailbox.displayName}
								subject={message.subject}
								from={message.fromAddr}
								fromName={message.fromContactName ?? null}
								receivedAt={message.createdAt}
							/>
						</Link>
					</li>
				))}
			</ul>
			{total > PAGE_SIZE && (
				<div className="flex shrink-0 items-center justify-end gap-2 border-t border-neutral-200 px-4 py-2 text-xs text-neutral-600">
					{t("list.range", { start: offset + 1, end: Math.min(offset + PAGE_SIZE, total), total })}
					<button type="button" className={ICON_BUTTON} disabled={!offset} aria-label={t("list.previousPage")} onClick={() => setOffset(offset - PAGE_SIZE)}>
						<ChevronLeft className="h-4 w-4 rtl:rotate-180" />
					</button>
					<button type="button" className={ICON_BUTTON} disabled={offset + PAGE_SIZE >= total} aria-label={t("list.nextPage")} onClick={() => setOffset(offset + PAGE_SIZE)}>
						<ChevronRight className="h-4 w-4 rtl:rotate-180" />
					</button>
				</div>
			)}
		</>
	);
}

export function MailNotifications() {
	const { mailboxes } = useSelectedMailbox();
	// Unmount the panel and its counts when the mailbox provider resets on account switch.
	return mailboxes.length ? <NotificationBell /> : null;
}

function NotificationBell() {
	const { t } = useLanguage();
	const { mailboxes, refreshMailboxes } = useSelectedMailbox();
	const { counts } = useMessageCounts(null);
	const unread = counts.folders.inbox.unread;
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const label = t("settingsPage.inbox.notifications");
	useDismissible(open, () => setOpen(false), ref);

	return (
		<div ref={ref} className="relative shrink-0">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={open ? "mail-notifications" : undefined}
				aria-label={`${label} · ${t("list.unread")} (${unread})`}
				title={label}
				className="relative flex h-10 w-10 items-center justify-center rounded-full text-neutral-600 hover:bg-neutral-200 aria-expanded:bg-blue-100 aria-expanded:text-blue-700"
				onClick={() => {
					if (!open) refreshMailboxes();
					setOpen(!open);
				}}
			>
				<Bell className="h-5 w-5" aria-hidden />
				{unread > 0 && <span aria-hidden className="absolute -end-1 top-0 min-w-4 rounded-full bg-blue-700 px-1 text-[10px] font-semibold leading-4 text-white">{unread > 99 ? "99+" : unread}</span>}
			</button>
			{open && (
				<section id="mail-notifications" aria-label={label} className="absolute end-0 top-12 z-90 flex max-h-[min(38rem,calc(100dvh-5rem))] w-[400px] flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-xl max-md:fixed max-md:inset-x-3 max-md:top-16 max-md:w-auto">
					<div className="flex shrink-0 items-center justify-between gap-2 border-b border-neutral-200 px-5 py-3">
						<div>
							<h2 className="font-semibold text-neutral-900">{label}</h2>
							<p className="mt-0.5 text-xs text-neutral-500">{t("list.showingUnread")} · {t("account.inboxes", { count: mailboxes.length })}</p>
						</div>
						<button type="button" className={ICON_BUTTON} aria-label={t("navigation.close")} onClick={() => setOpen(false)}>
							<X className="h-4 w-4" />
						</button>
					</div>
					<UnreadNotifications onClose={() => setOpen(false)} />
				</section>
			)}
		</div>
	);
}
