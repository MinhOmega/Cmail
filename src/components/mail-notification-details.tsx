"use client";

import { useLanguage } from "@/components/language-provider";
import { notificationSender } from "@/lib/realtime/message-notification";
import type { NewMessageNotification } from "@/lib/realtime/types";
import { formatUserDate } from "@/lib/time/utils";

type NotificationDetails = Pick<NewMessageNotification,
	"mailboxAddress" | "mailboxName" | "deliveredAddress" | "subject" | "from" | "fromName"
> & {
	receivedAt?: string;
	headerRecipient?: { address: string; cc: boolean };
};

export function MailNotificationDetails({
	mailboxAddress, mailboxName, deliveredAddress, subject, from, fromName, receivedAt, headerRecipient,
}: NotificationDetails) {
	const { t } = useLanguage();
	const recipient = deliveredAddress || headerRecipient?.address;
	const routed = recipient && mailboxAddress && recipient.toLowerCase() !== mailboxAddress.toLowerCase();
	const sender = notificationSender(from, fromName);

	return (
		<>
			<div className="flex items-baseline justify-between gap-2">
				<p className="truncate text-xs font-medium text-neutral-600">
					{receivedAt ? t("navigation.inbox") : t("notification.newEmail")}
					{mailboxName && <> · <bdi>{mailboxName}</bdi></>}
				</p>
				{receivedAt && (
					<time dateTime={receivedAt} className="shrink-0 text-xs text-neutral-500">
						{formatUserDate(receivedAt, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
					</time>
				)}
			</div>
			{(recipient || mailboxAddress) && (
				<p className="mt-0.5 text-xs font-medium text-blue-700 [overflow-wrap:anywhere]">
					{!recipient ? mailboxAddress : headerRecipient?.cc
						? <>{t("message.cc")} <bdi>{recipient}</bdi></>
						: t("followUp.to", { to: recipient })}
					{routed && <> → <bdi>{mailboxAddress}</bdi></>}
				</p>
			)}
			<p dir="auto" className="mt-1 line-clamp-2 text-sm font-semibold text-neutral-900 [overflow-wrap:anywhere]">
				{subject || t("list.noSubject")}
			</p>
			<p className="mt-0.5 text-xs text-neutral-600 [overflow-wrap:anywhere]">
				{t("notification.from", { sender })}
			</p>
		</>
	);
}
