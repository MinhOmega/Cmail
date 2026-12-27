const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The assistants' own callbacks. Not their hosts: chatgpt.com also serves callbacks of other people's GPTs. */
const KNOWN_CALLBACKS = new Set(["https://chatgpt.com/connector_platform_oauth_redirect", "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const CHATGPT_CONNECTOR_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/;
const MAX_REDIRECT_URI_LENGTH = 1000;

function parse(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

export function isLoopbackRedirect(value: string): boolean {
	const url = parse(value);
	return !!url && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** https anywhere, or http back to an app on the user's own machine (RFC 8252 §7.3). */
export function isAcceptableRedirectUri(value: string): boolean {
	if (value.length > MAX_REDIRECT_URI_LENGTH || value.includes("#")) return false;
	const url = parse(value);
	if (!url || url.username || url.password) return false;
	return url.protocol === "https:" || isLoopbackRedirect(value);
}

/** Exact string match, except that a native app picks its loopback port at run time. */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
	if (!isAcceptableRedirectUri(requested)) return false;
	if (registered.includes(requested)) return true;
	if (!isLoopbackRedirect(requested)) return false;
	const url = new URL(requested);
	return registered.some((value) => {
		const candidate = parse(value);
		return !!candidate && isLoopbackRedirect(value) && candidate.hostname === url.hostname && candidate.pathname === url.pathname && candidate.search === url.search;
	});
}

/** Everything else is shown as unverified, and is never redirected to without the user's say. */
export function isKnownRedirect(value: string): boolean {
	return KNOWN_CALLBACKS.has(value) || CHATGPT_CONNECTOR_CALLBACK.test(value) || isLoopbackRedirect(value);
}

export function redirectWith(redirectUri: string, parameters: Record<string, string | null>): string {
	const url = new URL(redirectUri);
	for (const [key, value] of Object.entries(parameters)) if (value !== null) url.searchParams.set(key, value);
	return url.toString();
}
