"use client";

import { ShieldAlert } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import type { AuthorizeResult } from "@/lib/oauth/types";
import { useLanguage } from "@/components/language-provider";

type Reason = Extract<AuthorizeResult, { kind: "error" }>["reason"];

const MESSAGES = { client: "oauth.invalidClient", redirect: "oauth.invalidRedirect", request: "oauth.invalidRequest" } as const satisfies Record<Reason, string>;

/** Shown instead of any redirect when the client, its return address or its request cannot be trusted. */
export function AuthorizeError({ reason }: { reason: Reason }) {
	const { t } = useLanguage();
	return (
		<AuthShell icon={ShieldAlert} title={t("oauth.invalidTitle")}>
			<p role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
				{t(MESSAGES[reason])}
			</p>
		</AuthShell>
	);
}
