import type { TextSlice } from "./serialize-types";

/** Most text of one message in one response; `body_offset` reads on. */
export const MAX_BODY_CHARS = 30_000;
/** Whole-response target, so a batch does not flood the model's context. */
export const MAX_RESPONSE_CHARS = 78_000;

/** Size of a value in the response, where a line break or quotation mark takes two characters. */
export const jsonLength = (value: unknown) => JSON.stringify(value).length;

/** Ends a cut before a surrogate pair rather than inside it. */
function safeEnd(text: string, end: number): number {
	if (end <= 0 || end >= text.length) return Math.min(Math.max(end, 0), text.length);
	const code = text.charCodeAt(end - 1);
	return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** Part of `text` from `offset`: at most `limit` characters, and at most `jsonLimit` once written as JSON. */
export function sliceText(text: string, offset: number, limit: number, jsonLimit = limit * 2): TextSlice {
	const start = Math.min(Math.max(offset, 0), text.length);
	let end = safeEnd(text, start + limit);
	for (let cost = jsonLength(text.slice(start, end)); cost > jsonLimit && end > start; cost = jsonLength(text.slice(start, end))) {
		end = safeEnd(text, start + Math.min(end - start - 1, Math.floor((end - start) * (jsonLimit / cost))));
	}
	const truncated = end < text.length;
	return { text: text.slice(start, end), length: text.length, truncated, nextOffset: truncated ? end : null };
}

/** Splits `total` characters over texts of these JSON lengths: short ones keep all they need, long ones share the rest. */
export function shareBudget(lengths: number[], total: number, cap = MAX_BODY_CHARS): number[] {
	const shares = lengths.map(() => 0);
	const order = lengths.map((length, index) => ({ index, need: Math.min(length, cap) })).sort((a, b) => a.need - b.need);
	let left = Math.max(total, 0);
	order.forEach(({ index, need }, position) => {
		shares[index] = Math.min(need, Math.floor(left / (order.length - position)));
		left -= shares[index];
	});
	return shares;
}

/** Characters left for bodies next to the rest of a response. */
export const bodyBudget = (metadata: unknown) => Math.max(10_000, MAX_RESPONSE_CHARS - jsonLength(metadata));

/** Runs of blank lines and spaces left behind by HTML layout carry no meaning and cost context. */
export function tidyText(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Shortens long header values, such as a list of hundreds of recipients. */
export function clip(value: string, limit: number): string {
	return value.length > limit ? `${value.slice(0, safeEnd(value, limit))}... (${value.length - limit} more characters)` : value;
}

function toBase64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function encodeToken(fields: (string | number)[]): string {
	return toBase64Url(new TextEncoder().encode(JSON.stringify(fields)));
}

export function decodeToken(token: string): unknown[] | null {
	try {
		const binary = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
		const fields: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
		return Array.isArray(fields) ? fields : null;
	} catch {
		return null;
	}
}

/** Image type by its first bytes: a declared type that is wrong makes clients reject the whole result. */
export function sniffImage(bytes: Uint8Array): string | null {
	const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
	if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
	if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	return null;
}

const TEXT_EXTENSIONS = /\.(txt|text|md|markdown|csv|tsv|json|jsonl|ndjson|xml|ya?ml|toml|ini|log|ics|vcf|eml|html?|css|sql|srt|vtt|tex|diff|patch)$/i;

export function isTextLike(filename: string, contentType: string): boolean {
	const type = contentType.split(";")[0].trim().toLowerCase();
	if (type.startsWith("text/") || type === "message/rfc822" || /^application\/(.+\+)?(json|xml|yaml|x-yaml|x-ndjson|csv)$/.test(type)) return true;
	return TEXT_EXTENSIONS.test(filename) && !/^(image|audio|video|font)\//.test(type);
}

/** Text of a file, or null when the bytes are not text after all. */
export function decodeText(bytes: Uint8Array): string | null {
	const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
	const text = new TextDecoder(encoding).decode(bytes);
	return text.includes("\0") ? null : text;
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	return btoa(binary);
}
