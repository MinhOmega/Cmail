import { parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { escapeHtml, textToHtml, wrapQuotedHtml } from "@/components/compose/rich-text-utils";
import { getEmailAddress, normalizeEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import type { AddressInput, BodyFormat, RenderedBody } from "./compose-types";
import { MailToolError } from "./define";
import type { MessageRow } from "./types";

export const MAX_RECIPIENTS = 50;

type HtmlNode = DefaultTreeAdapterTypes.ChildNode;
type HtmlParent = DefaultTreeAdapterTypes.ParentNode;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const ADDRESS = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+\.[^\s@<>"(),;:\\[\]]+$/;

/** Addresses from arrays or comma lists, each checked. A line break would start a new header, so it is refused. */
export function parseRecipients(value: AddressInput | undefined, label: string): string[] {
	const result: string[] = [];
	for (const item of typeof value === "string" ? [value] : value ?? []) {
		if (CONTROL_CHARACTERS.test(item)) throw new MailToolError(`${label} contains a line break or control character. Pass plain email addresses.`);
		for (const entry of splitEmailAddressList(item)) {
			if (entry.length > 500 || !ADDRESS.test(getEmailAddress(entry))) throw new MailToolError(`${label}: "${entry.slice(0, 100)}" is not an email address. Look up the full address, or ask the user for it.`);
			result.push(entry);
		}
	}
	return result;
}

/** Drops an address named twice, keeping the most visible place, and checks the total. */
export function uniqueRecipients(lists: { to: string[]; cc: string[]; bcc: string[] }): { to: string[]; cc: string[]; bcc: string[] } {
	const seen = new Set<string>();
	const unique = (list: string[]) => list.filter((entry) => {
		const address = normalizeEmailAddress(entry);
		return !seen.has(address) && !!seen.add(address);
	});
	const result = { to: unique(lists.to), cc: unique(lists.cc), bcc: unique(lists.bcc) };
	if (seen.size > MAX_RECIPIENTS) throw new MailToolError(`A message can have at most ${MAX_RECIPIENTS} recipients in total; this one has ${seen.size}.`);
	return result;
}

export function checkSubject(value: string): string {
	if (CONTROL_CHARACTERS.test(value)) throw new MailToolError("The subject must be a single line without control characters.");
	return value.trim();
}

/** A subject taken from received mail is cleaned instead of refused: the model did not write it. */
const singleLine = (value: string | null) => (value ?? "").replace(new RegExp(CONTROL_CHARACTERS, "g"), " ").trim().slice(0, 900);

export function replySubject(subject: string | null): string {
	const value = singleLine(subject);
	return /^re\s*(\[\d+\])?\s*:/i.test(value) ? value : `Re: ${value}`.trim();
}

export function forwardSubject(subject: string | null): string {
	const value = singleLine(subject);
	return /^fwd?:/i.test(value) ? value : `Fwd: ${value}`.trim();
}

/** Removed with everything inside them. */
const DROPPED_TAGS = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "svg", "math", "template", "noscript", "noembed", "noframes", "xmp", "plaintext", "audio", "video", "select", "textarea", "title"]);
/** Removed, keeping their text. */
const UNWRAPPED_TAGS = new Set(["form", "input", "button", "link", "meta", "base", "source"]);
const DROPPED_ATTRIBUTES = new Set(["srcset", "srcdoc", "is", "slot", "action", "formaction", "ping", "popover", "popovertarget", "popovertargetaction", "command", "commandfor", "interestfor"]);
const UNSAFE_CSS = /expression\s*\(|javascript:|behavior\s*:|-moz-binding|@import/i;

function safeUrl(attribute: string, value: string): boolean {
	// Browsers ignore whitespace and control characters inside a scheme.
	// eslint-disable-next-line no-control-regex
	const url = value.replace(/[\u0000-\u0020]/g, "");
	if (attribute === "href") return /^(?:https?:|mailto:|tel:|#)/i.test(url);
	return /^(?:https?:|cid:|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(url);
}

function cleanChildren(parent: HtmlParent): void {
	const kept: HtmlNode[] = [];
	for (const node of parent.childNodes) {
		if (node.nodeName === "#comment" || node.nodeName === "#documentType") continue;
		if (!("tagName" in node)) {
			kept.push(node);
			continue;
		}
		if (DROPPED_TAGS.has(node.tagName)) continue;
		cleanChildren(node);
		if (UNWRAPPED_TAGS.has(node.tagName)) {
			kept.push(...node.childNodes);
			continue;
		}
		if (node.tagName === "style" && UNSAFE_CSS.test(node.childNodes.map((child) => ("value" in child ? child.value : "")).join(""))) continue;
		node.attrs = node.attrs.filter(({ name, value }) => {
			if (name.startsWith("on") || name.includes(":") || DROPPED_ATTRIBUTES.has(name)) return false;
			if (["href", "src", "background", "poster", "cite", "longdesc"].includes(name)) return safeUrl(name, value);
			return name !== "style" || !UNSAFE_CSS.test(value);
		});
		kept.push(node);
	}
	for (const node of kept) node.parentNode = parent;
	parent.childNodes = kept;
}

/** `<ann@ext.test>` and `<https://...>` are text people write, which an HTML parser would take for tags and drop. */
const AUTOLINK = /<((?:mailto:)?[^\s<>"'=/]+@[^\s<>"'=]+|https?:\/\/[^\s<>"]+)>/gi;
/** Tags mail bodies are written with. Programming and placeholder words such as object, map or title are left out. */
const HTML_TAG = /<\/?(?:!doctype|html|head|body|style|p|div|span|br|hr|a|b|i|u|s|em|strong|small|sub|sup|big|strike|del|ins|mark|font|center|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|blockquote|pre|code|tt|kbd|img|figure|figcaption|section|article|header|footer|main)(?=[\s/>])/i;

const BLOCK_TAGS = new Set(["p", "div", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "table", "ul", "ol", "hr", "center", "section", "article", "header", "footer"]);

function plainText(parent: HtmlParent, preserve = false): string {
	let index = 0;
	return parent.childNodes.map((node): string => {
		if (node.nodeName === "#text" && "value" in node) return preserve ? node.value : node.value.replace(/\s+/g, " ");
		if (!("tagName" in node) || node.tagName === "style") return "";
		if (node.tagName === "br") return "\n";
		const attribute = (name: string) => node.attrs.find((item) => item.name === name)?.value ?? "";
		if (node.tagName === "img") return attribute("alt");
		const inner = plainText(node, preserve || node.tagName === "pre");
		if (node.tagName === "li") return `\n${parent.nodeName === "ol" ? `${++index}.` : "-"} ${inner.trim()}`;
		if (node.tagName === "a") {
			const href = attribute("href");
			return /^https?:/i.test(href) && href !== inner.trim() ? `${inner} (${href})` : inner;
		}
		if (node.tagName === "blockquote") return `\n${inner.trim().split("\n").map((line) => `> ${line}`).join("\n")}\n`;
		if (node.tagName === "td" || node.tagName === "th") return `${inner} `;
		return BLOCK_TAGS.has(node.tagName) ? `\n${inner}\n` : inner;
	}).join("");
}

/**
 * Safe HTML and its text/plain part. The composer sanitises and converts with DOMPurify and the
 * browser's DOM, neither of which exists in a Worker, so this applies the same tag and URL rules
 * to a parse5 tree.
 */
export function prepareOutgoingHtml(source: string): RenderedBody {
	const tree = parseFragment(source.replace(AUTOLINK, "&lt;$1&gt;"));
	cleanChildren(tree);
	return {
		html: serialize(tree),
		text: plainText(tree).replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n").trim(),
	};
}

export function renderBody(body: string, format: BodyFormat = "html"): RenderedBody {
	const value = body.replace(/\r\n?/g, "\n").trim();
	if (!value) return { html: "", text: "" };
	// Plain prose sent as HTML would lose its line breaks and anything in angle brackets.
	return format === "text" || !HTML_TAG.test(value) ? { html: textToHtml(value), text: value } : prepareOutgoingHtml(value);
}

export function isEmptyBody(body: RenderedBody): boolean {
	return !body.text.trim() && !/<img\b/i.test(body.html);
}

/** The note, then the original under the header block and fold the composer uses for a forward. */
export function renderForward(note: RenderedBody, source: Pick<MessageRow, "fromAddr" | "toAddr" | "ccAddr" | "subject" | "createdAt" | "textBody" | "htmlBody">): RenderedBody {
	const lines = [
		"---------- Forwarded message ---------",
		`From: ${source.fromAddr}`,
		`Date: ${source.createdAt.toUTCString()}`,
		`Subject: ${source.subject || "(no subject)"}`,
		`To: ${source.toAddr}`,
		...(source.ccAddr ? [`Cc: ${source.ccAddr}`] : []),
	];
	const original = source.htmlBody ? prepareOutgoingHtml(source.htmlBody) : { html: textToHtml(source.textBody), text: source.textBody ?? "" };
	const separator = note.html ? "<br>" : "";
	return {
		html: `${note.html}${separator}${wrapQuotedHtml(`<div>${lines.map(escapeHtml).join("<br>")}</div><br>${original.html}`)}`,
		text: [note.text, lines.join("\n"), original.text.trim()].filter(Boolean).join("\n\n"),
	};
}
