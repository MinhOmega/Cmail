function base64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** 256 random bits behind a readable prefix. Only `sha256Hex` of it is ever stored. */
export function randomSecret(prefix: string): string {
	return `${prefix}${base64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

async function sha256(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export async function sha256Hex(value: string): Promise<string> {
	return Array.from(await sha256(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqual(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	let difference = 0;
	for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
	return difference === 0;
}

/** RFC 7636 S256; `plain` is not offered. */
export async function verifierMatches(verifier: string, challenge: string): Promise<boolean> {
	return /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && constantTimeEqual(base64Url(await sha256(verifier)), challenge);
}
