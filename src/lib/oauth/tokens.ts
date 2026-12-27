import { and, eq, isNull } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { apiKeys, oauthClients, oauthTokens, users } from "@/db/schema";
import { parseScopes, scopesToJson } from "@/lib/api-keys";
import { newId } from "@/lib/ids";
import { findStoredClient } from "./clients";
import { constantTimeEqual, randomSecret, sha256Hex, verifierMatches } from "./crypto-utils";
import { OAuthError } from "./errors";
import { revokeGrants } from "./grants";
import { isOwnResource, mcpResource } from "./origin-utils";
import { requestedScopes } from "./scopes";
import type { OAuthClient, TokenResponse } from "./types";

const ACCESS_TTL_SECONDS = 3600;
const REFRESH_TTL_MS = 60 * 86_400_000;
/**
 * claude.ai and ChatGPT refresh from several workers at once; a losing one repeats the same token within
 * moments, and refusing it would sign the user out. The price: a refresh token stolen and replayed within
 * this window yields a second valid pair unnoticed. It stays short for that reason, and a later replay
 * still revokes the grant.
 */
const REFRESH_GRACE_MS = 60_000;
export const ACCESS_TOKEN_PREFIX = "cmo_at_";

type TokenRow = typeof oauthTokens.$inferSelect;

function decodeBasic(authorization: string): { id: string; secret: string } | null {
	try {
		const decoded = atob(authorization.slice(6).trim());
		const separator = decoded.indexOf(":");
		if (separator < 0) return null;
		// RFC 6749 §2.3.1: both halves are form-encoded before base64.
		const decode = (value: string) => decodeURIComponent(value.replaceAll("+", " "));
		return { id: decode(decoded.slice(0, separator)), secret: decode(decoded.slice(separator + 1)) };
	} catch {
		return null;
	}
}

export async function authenticateClient(db: AppDatabase, request: Request, form: URLSearchParams): Promise<OAuthClient> {
	const invalid = () => new OAuthError("invalid_client", "Client authentication failed", 401);
	const authorization = request.headers.get("Authorization") ?? "";
	const basic = /^basic /i.test(authorization) ? decodeBasic(authorization) : null;
	if (/^basic /i.test(authorization) && !basic) throw invalid();
	if (basic && form.has("client_secret")) throw new OAuthError("invalid_request", "Use one client authentication method");
	const clientId = basic?.id ?? form.get("client_id") ?? "";
	if (basic && form.has("client_id") && form.get("client_id") !== clientId) throw invalid();
	const client = await findStoredClient(db, clientId);
	if (!client) throw invalid();
	if (client.authMethod !== "none") {
		const secret = basic?.secret ?? form.get("client_secret") ?? "";
		if (!client.secretHash || !constantTimeEqual(await sha256Hex(secret), client.secretHash)) throw invalid();
	}
	return client;
}

async function findToken(db: AppDatabase, token: string): Promise<TokenRow | null> {
	const [row] = await db.select().from(oauthTokens).where(eq(oauthTokens.tokenHash, await sha256Hex(token))).limit(1);
	return row ?? null;
}

/** Marks a code or refresh token used. Only one of several concurrent requests gets `true`. */
async function claim(db: AppDatabase, id: string): Promise<boolean> {
	const claimed = await db.update(oauthTokens).set({ usedAt: new Date() }).where(and(eq(oauthTokens.id, id), isNull(oauthTokens.usedAt))).returning({ id: oauthTokens.id });
	return claimed.length > 0;
}

/** The grant behind a token and its owner, or null once either is gone, disabled or deleted. */
export async function findLiveGrant(db: AppDatabase, grantId: string) {
	const [row] = await db.select({ grant: apiKeys, user: users }).from(apiKeys).innerJoin(users, eq(users.id, apiKeys.userId)).where(and(eq(apiKeys.id, grantId), eq(apiKeys.kind, "oauth"))).limit(1);
	return row && !row.user.disabled && !row.user.deletedAt ? row : null;
}

const invalidGrant = (description = "The grant is invalid, expired or revoked") => new OAuthError("invalid_grant", description);

async function issueTokens(db: AppDatabase, source: TokenRow, accessScopes: string[]): Promise<TokenResponse> {
	if (!(await findLiveGrant(db, source.grantId))) throw invalidGrant();
	const now = new Date();
	const accessToken = randomSecret(ACCESS_TOKEN_PREFIX);
	const refreshToken = randomSecret("cmo_rt_");
	const shared = { grantId: source.grantId, clientId: source.clientId, resource: source.resource, createdAt: now };
	try {
		await db.insert(oauthTokens).values([
			{ ...shared, id: newId("oat"), type: "access", tokenHash: await sha256Hex(accessToken), scopes: scopesToJson(accessScopes), expiresAt: new Date(now.getTime() + ACCESS_TTL_SECONDS * 1000) },
			{ ...shared, id: newId("oat"), type: "refresh", tokenHash: await sha256Hex(refreshToken), scopes: source.scopes, expiresAt: new Date(now.getTime() + REFRESH_TTL_MS) },
		]);
	} catch (error) {
		// Revoked between the check and the insert: the foreign key refuses the tokens.
		if (!(await findLiveGrant(db, source.grantId))) throw invalidGrant();
		throw error;
	}
	await db.update(oauthClients).set({ lastUsedAt: now }).where(eq(oauthClients.clientId, source.clientId));
	return { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: refreshToken, scope: accessScopes.join(" ") };
}

/** The stored token, provided it is of the right type, belongs to this client and was issued on this origin. */
async function presentedToken(db: AppDatabase, origin: string, client: OAuthClient, form: URLSearchParams, type: "code" | "refresh", value: string | null): Promise<TokenRow> {
	if (!value) throw new OAuthError("invalid_request", `${type === "code" ? "code" : "refresh_token"} is required`);
	if (!form.getAll("resource").every((resource) => isOwnResource(origin, resource))) throw new OAuthError("invalid_target", "The resource is not served here");
	const row = await findToken(db, value);
	if (!row || row.type !== type || row.clientId !== client.clientId || row.resource !== mcpResource(origin)) throw invalidGrant();
	return row;
}

export async function exchangeCode(db: AppDatabase, origin: string, client: OAuthClient, form: URLSearchParams): Promise<TokenResponse> {
	const row = await presentedToken(db, origin, client, form, "code", form.get("code"));
	const replayed = async () => {
		await revokeGrants(db, [row.grantId]);
		return invalidGrant("The code was already used");
	};
	if (row.usedAt) throw await replayed();
	if (row.expiresAt.getTime() <= Date.now()) throw invalidGrant("The code has expired");
	// OAuth 2.1 no longer sends redirect_uri here; when a client does, it must be the one it used.
	if (form.has("redirect_uri") && form.get("redirect_uri") !== row.redirectUri) throw invalidGrant("redirect_uri does not match");
	if (!row.codeChallenge || !(await verifierMatches(form.get("code_verifier") ?? "", row.codeChallenge))) throw invalidGrant("code_verifier does not match");
	if (!(await claim(db, row.id))) throw await replayed();
	return issueTokens(db, row, parseScopes(row.scopes));
}

export async function refreshGrant(db: AppDatabase, origin: string, client: OAuthClient, form: URLSearchParams): Promise<TokenResponse> {
	const row = await presentedToken(db, origin, client, form, "refresh", form.get("refresh_token"));
	if (row.expiresAt.getTime() <= Date.now()) throw invalidGrant();
	const granted = parseScopes(row.scopes);
	const requested = requestedScopes(form.get("scope"));
	// Clients repeat the scope they first asked for, even when the user allowed less of it.
	const accessScopes = requested.length ? granted.filter((scope) => requested.includes(scope)) : granted;
	if (!accessScopes.length) throw new OAuthError("invalid_scope", "The grant has none of these scopes");
	if (!(await claim(db, row.id))) {
		const [current] = await db.select({ usedAt: oauthTokens.usedAt }).from(oauthTokens).where(eq(oauthTokens.id, row.id)).limit(1);
		if (!current) throw invalidGrant();
		if (current.usedAt && Date.now() - current.usedAt.getTime() > REFRESH_GRACE_MS) {
			await revokeGrants(db, [row.grantId]);
			throw invalidGrant("The refresh token was already used");
		}
	}
	return issueTokens(db, row, accessScopes);
}

/** RFC 7009: giving up a refresh token ends the whole grant; anything unknown is a silent success. */
export async function revokeToken(db: AppDatabase, client: OAuthClient, token: string): Promise<void> {
	const row = await findToken(db, token);
	if (!row || row.clientId !== client.clientId) return;
	if (row.type === "access") await db.delete(oauthTokens).where(eq(oauthTokens.id, row.id));
	else await revokeGrants(db, [row.grantId]);
}

/** The live grant an access token presented at `origin`/mcp belongs to. */
export async function resolveAccessToken(db: AppDatabase, origin: string, token: string) {
	const row = await findToken(db, token);
	if (!row || row.type !== "access" || row.expiresAt.getTime() <= Date.now() || row.resource !== mcpResource(origin)) return null;
	const live = await findLiveGrant(db, row.grantId);
	if (!live) return null;
	const granted = parseScopes(live.grant.scopes);
	return { ...live, scopes: parseScopes(row.scopes).filter((scope) => granted.includes(scope)) };
}
