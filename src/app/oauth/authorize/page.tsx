import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { authPageMetadata } from "@/app/(auth)/auth-metadata";
import { getDb } from "@/db";
import { getUserFromSession, SESSION_COOKIE } from "@/lib/auth/session";
import { hasAdminAccount } from "@/lib/auth/setup";
import { getEnv } from "@/lib/cloudflare";
import { listAccessibleMailboxes } from "@/lib/mailboxes/access";
import { validateAuthorizeRequest } from "@/lib/oauth/authorize";
import { publicOrigin, requestFromHeaders } from "@/lib/oauth/origin-utils";
import { isKnownRedirect, isLoopbackRedirect } from "@/lib/oauth/redirect-utils";
import { loginPathFor } from "@/lib/oauth/return-path-utils";
import { AuthorizeError } from "./authorize-error";
import { ConsentClient } from "./consent-client";
import { toSearchParams } from "./utils";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("oauth.title");

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
	const env = getEnv();
	const parameters = toSearchParams(await searchParams);
	const path = `/oauth/authorize?${parameters}`;
	if (!(await hasAdminAccount(env))) redirect("/setup");
	// Signing in comes first, so strangers cannot make this server fetch client metadata.
	const user = await getUserFromSession(env, (await cookies()).get(SESSION_COOKIE)?.value);
	if (!user) redirect(loginPathFor(path));

	const origin = publicOrigin(env, requestFromHeaders(env, await headers(), path));
	if (!origin) return <AuthorizeError reason="client" />;
	const db = getDb(env);
	const result = await validateAuthorizeRequest(db, origin, parameters);
	if (result.kind === "error") return <AuthorizeError reason={result.reason} />;
	if (result.kind === "redirect") redirect(result.url);

	const { client, redirectUri, scopes, resource } = result.request;
	const mailboxes = await listAccessibleMailboxes(db, user);
	return (
		<ConsentClient
			query={parameters.toString()}
			clientName={client.name}
			resource={resource}
			redirectHost={new URL(redirectUri).host}
			loopback={isLoopbackRedirect(redirectUri)}
			known={isKnownRedirect(redirectUri)}
			account={{ id: user.id, email: user.email }}
			switchAccountPath={loginPathFor(path, { add: true })}
			scopes={scopes}
			mailboxes={mailboxes.map((mailbox) => ({ id: mailbox.id, address: `${mailbox.localPart}@${mailbox.hostname}` }))}
		/>
	);
}
