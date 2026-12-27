import { and, asc, count, eq, inArray, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import type { AppDatabase } from "@/db";
import { oauthClients } from "@/db/schema";
import { readRawBody } from "@/lib/http/request";
import { newId } from "@/lib/ids";
import { assertResolvesPublic, isPublicHttpsUrl } from "@/lib/security/public-url";
import { randomSecret, sha256Hex } from "./crypto-utils";
import { OAuthError } from "./errors";
import { KNOWN_CLIENT_DOCUMENTS } from "./known-clients";
import { isAcceptableRedirectUri } from "./redirect-utils";
import type { OAuthClient, OAuthClientAuthMethod, OAuthClientRow, OAuthNetwork } from "./types";

/** client_id is a primary key, and MySQL keeps those in VARCHAR(191). */
const MAX_CLIENT_ID_LENGTH = 191;
const MAX_REDIRECT_URIS = 10;
const MAX_REGISTERED_URI_BYTES = 2048;
/** Anyone can register, so the clients no user has approved yet may take up only this much room. */
const MAX_UNAPPROVED_CLIENTS = 2000;
const EVICTION_AGE_MS = 3_600_000;
/** D1 allows 100 bound parameters per statement. */
const MAX_EVICTIONS = 90;
/** Host check, request and body together: assistants give up on us after 10 s. */
const METADATA_TIMEOUT_MS = 5_000;
const METADATA_MAX_AGE_MS = 86_400_000;
const METADATA_MAX_BYTES = 32 * 1024;

const redirectUrisSchema = z.array(z.string()).min(1).max(MAX_REDIRECT_URIS);
const registrationSchema = z.object({
	redirect_uris: redirectUrisSchema,
	client_name: z.string().max(1000).optional(),
	token_endpoint_auth_method: z.string().optional(),
	grant_types: z.array(z.string()).max(10).optional(),
	response_types: z.array(z.string()).max(10).optional(),
});
const documentSchema = registrationSchema.extend({ client_id: z.string() });

/** The name is whatever the client says; drop control and direction-changing characters that could disguise it. */
function cleanClientName(name: string | undefined, fallback: string): string {
	const cleaned = (name ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").replace(/\s+/g, " ").trim();
	return Array.from(cleaned || fallback).slice(0, 80).join("");
}

function parseRedirectUris(value: string): string[] {
	const parsed: unknown = JSON.parse(value);
	return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function toClient(row: OAuthClientRow): OAuthClient {
	return { clientId: row.clientId, name: row.name, redirectUris: parseRedirectUris(row.redirectUris), authMethod: row.tokenEndpointAuthMethod, secretHash: row.clientSecretHash, source: row.source };
}

async function findClientRow(db: AppDatabase, clientId: string): Promise<OAuthClientRow | null> {
	if (!clientId || clientId.length > MAX_CLIENT_ID_LENGTH) return null;
	const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
	// MySQL compares keys case-insensitively; a client_id is case-sensitive.
	return row?.clientId === clientId ? row : null;
}

export async function findStoredClient(db: AppDatabase, clientId: string): Promise<OAuthClient | null> {
	const row = await findClientRow(db, clientId);
	return row && toClient(row);
}

/** RFC 7591. The secret is returned once and stored only as a hash. */
export async function registerClient(db: AppDatabase, metadata: unknown) {
	const parsed = registrationSchema.safeParse(metadata);
	if (!parsed.success) throw new OAuthError(parsed.error.issues[0]?.path[0] === "redirect_uris" ? "invalid_redirect_uri" : "invalid_client_metadata", "The client metadata is not valid");
	const { redirect_uris: redirectUris, grant_types: grantTypes, response_types: responseTypes } = parsed.data;
	if (!redirectUris.every(isAcceptableRedirectUri)) throw new OAuthError("invalid_redirect_uri", "Redirect URIs must use https, or http on a loopback address, without a fragment");
	if (new TextEncoder().encode(redirectUris.join("")).byteLength > MAX_REGISTERED_URI_BYTES) throw new OAuthError("invalid_redirect_uri", "The redirect URIs are too long");
	if (grantTypes && !grantTypes.includes("authorization_code")) throw new OAuthError("invalid_client_metadata", "Only the authorization_code grant is supported");
	if (responseTypes && !responseTypes.includes("code")) throw new OAuthError("invalid_client_metadata", "Only the code response type is supported");
	// RFC 7591 §2: a client that names no method gets client_secret_basic.
	const method = parsed.data.token_endpoint_auth_method ?? "client_secret_basic";
	if (!isAuthMethod(method)) throw new OAuthError("invalid_client_metadata", "Unsupported token_endpoint_auth_method");
	await makeRoomForClient(db);
	const clientId = newId("client");
	const secret = method === "none" ? null : randomSecret("cmo_cs_");
	const createdAt = new Date();
	const name = cleanClientName(parsed.data.client_name, new URL(redirectUris[0]).host);
	await db.insert(oauthClients).values({
		clientId,
		name,
		redirectUris: JSON.stringify(redirectUris),
		tokenEndpointAuthMethod: method,
		clientSecretHash: secret ? await sha256Hex(secret) : null,
		source: "dcr",
		createdAt,
	});
	return {
		client_id: clientId,
		client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
		...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
		client_name: name,
		redirect_uris: redirectUris,
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: method,
	};
}

/** `last_used_at` is set with a client's first grant, so a null one was never approved. */
const unapproved = and(eq(oauthClients.source, "dcr"), isNull(oauthClients.lastUsedAt));

/** Evicts the oldest never-approved registrations when they fill their quota; ones from the last hour may still be mid sign-in. */
async function makeRoomForClient(db: AppDatabase): Promise<void> {
	const [{ total }] = await db.select({ total: count() }).from(oauthClients).where(unapproved);
	const excess = Number(total) - MAX_UNAPPROVED_CLIENTS + 1;
	if (excess <= 0) return;
	const oldest = await db.select({ id: oauthClients.clientId }).from(oauthClients)
		.where(and(unapproved, lt(oauthClients.createdAt, new Date(Date.now() - EVICTION_AGE_MS))))
		.orderBy(asc(oauthClients.createdAt)).limit(Math.min(excess, MAX_EVICTIONS));
	// The condition is repeated so a client approved in between survives.
	const evicted = oldest.length ? await db.delete(oauthClients).where(and(unapproved, inArray(oauthClients.clientId, oldest.map((row) => row.id)))).returning({ id: oauthClients.clientId }) : [];
	if (evicted.length < excess) throw new OAuthError("temporarily_unavailable", "Too many pending registrations", 503);
}

function isAuthMethod(value: string): value is OAuthClientAuthMethod {
	return value === "none" || value === "client_secret_post" || value === "client_secret_basic";
}

/** A client_id that is itself the URL of the client's metadata (Client ID Metadata Documents). */
function isMetadataUrl(clientId: string): boolean {
	if (clientId.length > MAX_CLIENT_ID_LENGTH || !isPublicHttpsUrl(clientId)) return false;
	const url = new URL(clientId);
	return url.href === clientId && url.pathname !== "/" && !url.hash && !url.port;
}

async function fetchMetadataClient(clientId: string, network: OAuthNetwork): Promise<OAuthClient | null> {
	const signal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
	const expired = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	try {
		await Promise.race([(network.assertPublicHost ?? assertResolvesPublic)(new URL(clientId).hostname), expired]);
		const response = await (network.fetch ?? fetch)(clientId, { redirect: "manual", signal, headers: { Accept: "application/json" } });
		if (response.status !== 200) {
			void response.body?.cancel().catch(() => undefined);
			console.warn("OAuth client metadata could not be read", { host: new URL(clientId).host, status: response.status });
			return null;
		}
		const document = documentSchema.parse(JSON.parse(new TextDecoder().decode(await readRawBody(response, METADATA_MAX_BYTES))));
		if (document.client_id !== clientId || !document.redirect_uris.every((uri) => uri.length <= 1000)) return null;
		// Such a client cannot hold a shared secret. It is always treated as public, even when it would
		// prefer private_key_jwt (ChatGPT does): PKCE and the declared redirect URIs protect the code, and
		// `none` is the only method our metadata offers that it can use.
		if (document.token_endpoint_auth_method?.startsWith("client_secret_")) return null;
		return { clientId, name: cleanClientName(document.client_name, new URL(clientId).host), redirectUris: document.redirect_uris, authMethod: "none", secretHash: null, source: "cimd" };
	} catch (error) {
		console.warn("OAuth client metadata could not be used", { host: new URL(clientId).host, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Reads a client's document at most once a day; a stored copy outlives a failed refresh, which the next sign-in retries. */
async function resolveMetadataClient(db: AppDatabase, clientId: string, network: OAuthNetwork): Promise<OAuthClient | null> {
	const stored = await findClientRow(db, clientId);
	if (stored?.metadataFetchedAt && Date.now() - stored.metadataFetchedAt.getTime() < METADATA_MAX_AGE_MS) return toClient(stored);
	const client = await fetchMetadataClient(clientId, network);
	if (!client) {
		if (stored) return toClient(stored);
		const known = Object.hasOwn(KNOWN_CLIENT_DOCUMENTS, clientId) ? KNOWN_CLIENT_DOCUMENTS[clientId] : null;
		if (!known) return null;
		// Tokens refer to the client's row. No fetch time is stored, so the next sign-in tries the live document again.
		await db.insert(oauthClients).values({ clientId, source: "cimd", tokenEndpointAuthMethod: "none", name: known.name, redirectUris: JSON.stringify(known.redirectUris) }).onConflictDoNothing({ target: oauthClients.clientId });
		return { clientId, ...known, authMethod: "none", secretHash: null, source: "cimd" };
	}
	const document = { name: client.name, redirectUris: JSON.stringify(client.redirectUris), metadataFetchedAt: new Date() };
	await db.insert(oauthClients).values({ clientId, source: "cimd", tokenEndpointAuthMethod: "none", ...document }).onConflictDoUpdate({ target: oauthClients.clientId, set: document });
	return client;
}

/** The client a sign-in names. Only call it for a signed-in user, since it may fetch and store a document. */
export async function resolveAuthorizeClient(db: AppDatabase, clientId: string, network: OAuthNetwork = {}): Promise<OAuthClient | null> {
	return isMetadataUrl(clientId) ? resolveMetadataClient(db, clientId, network) : findStoredClient(db, clientId);
}
