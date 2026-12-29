"use client";

import Link from "next/link";
import { Mail, X } from "@/components/icons";
import { notificationUrl } from "@/lib/realtime/message-notification";
import { MailNotificationDetails } from "./mail-notification-details";
import { useLanguage } from "@/components/language-provider";
import type { NewMessagePopupProps } from "./new-message-popup-types";

export function NewMessagePopup({
	notification,
	onDismiss,
}: NewMessagePopupProps) {
	const { t } = useLanguage();
	return (
		<div className="fixed end-3 top-16 z-[100] max-h-[calc(100dvh-5rem)] w-[min(400px,calc(100vw-24px))] overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-4 shadow-xl">
			<div className="flex items-start gap-3">
				<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700">
					<Mail className="h-5 w-5" />
				</div>
				<Link
					href={notificationUrl(notification.messageId, notification.mailboxId)}
					prefetch={false}
					onClick={onDismiss}
					className="min-w-0 flex-1"
				>
					<MailNotificationDetails {...notification} />
				</Link>
				<button
					type="button"
					onClick={onDismiss}
					className="rounded-full p-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-700"
				>
					<X className="h-4 w-4" />
					<span className="sr-only">{t("notification.dismiss")}</span>
				</button>
			</div>
		</div>
	);
}
