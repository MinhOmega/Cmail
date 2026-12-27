// Dev tooling (HMR, source maps) evaluates strings; production never needs to.
const scriptEval = process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'";

const csp = [
	"default-src 'self'",
	`script-src 'self' 'unsafe-inline'${scriptEval} https://challenges.cloudflare.com`,
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob: https:",
	"font-src 'self' data:",
	"connect-src 'self' ws: wss: https://challenges.cloudflare.com",
	// 'self' lets the Drive preview show PDFs and text files in an iframe.
	"frame-src 'self' https://challenges.cloudflare.com",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'self'",
	"upgrade-insecure-requests",
].join("; ");

export function getSecurityHeaders() {
	return [
		{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive, nosnippet, noimageindex" },
		{ key: "Content-Security-Policy", value: csp },
		{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
		{ key: "X-Content-Type-Options", value: "nosniff" },
		{ key: "X-Frame-Options", value: "SAMEORIGIN" },
		// No window the app opens or that opens the app keeps a reference to it.
		{ key: "Cross-Origin-Opener-Policy", value: "same-origin" },
		{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
		{
			key: "Permissions-Policy",
			value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		},
	];
}

/**
 * The consent page hands out access to a mailbox, so no page may frame it, not even our own.
 * Assistants open it (and the login in front of it) in a popup and wait for that window to return to
 * them. A `same-origin` opener policy would cut the link for good, so both pages leave it open.
 */
export function getConsentPageHeaders() {
	return [
		{ key: "Content-Security-Policy", value: csp.replace("frame-ancestors 'self'", "frame-ancestors 'none'") },
		{ key: "X-Frame-Options", value: "DENY" },
		...POPUP_HEADERS,
	];
}

const POPUP_HEADERS = [{ key: "Cross-Origin-Opener-Policy", value: "unsafe-none" }];

/** The header rules of next.config.ts. For a header set twice the later rule wins. */
export function getHeaderRules() {
	return [
		{ source: "/(.*)", headers: getSecurityHeaders() },
		{ source: "/oauth/authorize", headers: getConsentPageHeaders() },
		// Only a sign-in on its way to the consent page; the value is matched whole.
		{ source: "/login", has: [{ type: "query" as const, key: "next", value: "/oauth/authorize(?:\\?.*)?" }], headers: POPUP_HEADERS },
	];
}
