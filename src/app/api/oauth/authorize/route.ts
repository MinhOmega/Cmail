import { z } from "zod";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { readJsonBody } from "@/lib/http/request";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { validateAuthorizeRequest } from "@/lib/oauth/authorize";
import { createGrant, revokeUserGrant } from "@/lib/oauth/grants";
import { publicOrigin } from "@/lib/oauth/origin-utils";
import { redirectWith } from "@/lib/oauth/redirect-utils";
import { MCP_SCOPES, needsMailbox } from "@/lib/oauth/scopes";

const decisionSchema = z.object({
	query: z.string().max(12_000),
	accountId: z.string(),
	decision: z.enum(["approve", "deny"]),
	scopes: z.array(z.enum(MCP_SCOPES)).max(MCP_SCOPES.length),
	mailboxIds: z.array(z.string()).max(500),
});

const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The consent page's decision. Returns where the browser goes next; CSP `form-action` rules out a form post there. */
export async function POST(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return answer({ error: "Unauthorized" }, 401);
	if (!hasValidSessionMutationOrigin(request)) return answer({ error: "Invalid origin" }, 403);
	const origin = publicOrigin(env, request);
	if (!origin) return answer({ error: "Invalid host" }, 403);
	const parsed = decisionSchema.safeParse(await readJsonBody(request, 64 * 1024).catch(() => null));
	if (!parsed.success) return answer({ error: "Invalid decision" }, 400);
	const { query, accountId, decision } = parsed.data;
	if (accountId !== user.id) return answer({ error: "Another account is active now" }, 409);

	const db = getDb(env);
	const result = await validateAuthorizeRequest(db, origin, new URLSearchParams(query));
	if (result.kind === "error") return answer({ error: "Invalid authorization request" }, 400);
	if (result.kind === "redirect") return answer({ redirect: result.url });
	const { redirectUri, state } = result.request;
	if (decision === "deny") return answer({ redirect: redirectWith(redirectUri, { error: "access_denied", state, iss: origin }) });

	const scopes = MCP_SCOPES.filter((scope) => parsed.data.scopes.includes(scope));
	const mailboxIds = [...new Set(parsed.data.mailboxIds)];
	if (!scopes.length || !scopes.every((scope) => result.request.scopes.includes(scope))) return answer({ error: "Choose permissions the app asked for" }, 400);
	if (!mailboxIds.length && needsMailbox(scopes)) return answer({ error: "Choose a mailbox for mail permissions" }, 400);
	const accessible = new Set(await listAccessibleMailboxIds(db, user));
	if (!mailboxIds.every((id) => accessible.has(id))) return answer({ error: "Mailbox not found" }, 403);

	const { grantId, code } = await createGrant(db, user.id, result.request, scopes, mailboxIds);
	// A password change deletes sessions before grants, so one that ran meanwhile either saw this grant or ended this session.
	if ((await getCurrentUser(env, request))?.id !== user.id) {
		await revokeUserGrant(env, user.id, grantId);
		return answer({ error: "Unauthorized" }, 401);
	}
	return answer({ redirect: redirectWith(redirectUri, { code, state, iss: origin }) });
}
