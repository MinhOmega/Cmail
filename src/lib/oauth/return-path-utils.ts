const AUTHORIZE_PATH = "/oauth/authorize";
const PLACEHOLDER_ORIGIN = "https://cmail.invalid";
const MAX_LENGTH = 12_000;

/**
 * The `next` a login page may return to: only this app's own consent page. Anything else (another
 * origin, a protocol-relative or backslash trick, another path) is ignored.
 */
export function oauthReturnPath(value: unknown): string | null {
	if (typeof value !== "string" || value.length > MAX_LENGTH) return null;
	// eslint-disable-next-line no-control-regex
	if (!value.startsWith(AUTHORIZE_PATH) || /[\\\u0000-\u0020\u007f]/.test(value)) return null;
	try {
		const url = new URL(value, PLACEHOLDER_ORIGIN);
		if (url.origin !== PLACEHOLDER_ORIGIN || url.pathname !== AUTHORIZE_PATH) return null;
		return `${url.pathname}${url.search}`;
	} catch {
		return null;
	}
}

export function loginPathFor(returnPath: string, options: { add?: boolean } = {}): string {
	return `/login?${options.add ? "add=1&" : ""}next=${encodeURIComponent(returnPath)}`;
}
