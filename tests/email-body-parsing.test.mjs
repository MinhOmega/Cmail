import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "cmail-mail-body-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { parseRawMime, buildSnippet } from "./src/lib/email/parse.ts";
			export { getLatestEmailContent, splitRepliedEmailContent, htmlToReadableText } from "./src/lib/email/reply-content-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "mail-body-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { parseRawMime, buildSnippet, getLatestEmailContent, splitRepliedEmailContent, htmlToReadableText } =
	await import(pathToFileURL(join(directory, "entry.mjs")).href);

const parse = (inReplyTo) => {
	const raw = `From: a@b.example\r\nTo: c@d.example\r\nSubject: x\r\n${inReplyTo === null ? "" : `In-Reply-To: ${inReplyTo}\r\n`}\r\nbody\r\n`;
	return parseRawMime(new TextEncoder().encode(raw).buffer);
};

test("a single In-Reply-To id is stored without brackets", async () => {
	assert.equal((await parse("<one@x.example>")).inReplyTo, "one@x.example");
	assert.equal((await parse(null)).inReplyTo, null);
});

test("an In-Reply-To naming several ids keeps the last (immediate parent)", async () => {
	assert.equal((await parse("<one@x.example> <two@x.example>")).inReplyTo, "two@x.example");
});

test("numeric character references are decoded", () => {
	assert.equal(htmlToReadableText("<p>We&#8217;re open &#x2014; it&#39;s &#X27;on&#x27;</p>").trim(), "We’re open — it's 'on'");
});

test("each entity is decoded once, so escaped markup stays text", () => {
	assert.equal(htmlToReadableText("<p>Write &amp;lt;b&amp;gt; for bold &amp;amp; more</p>").trim(), "Write &lt;b&gt; for bold &amp; more");
	assert.equal(htmlToReadableText("<p>Tom &amp; Jerry &lt;3 &quot;cheese&quot;&nbsp;&apos;n&apos; crackers</p>").trim(), "Tom & Jerry <3 \"cheese\" 'n' crackers");
});

test("unknown names and out-of-range code points are left as they are", () => {
	assert.equal(htmlToReadableText("<p>&bogus; &#0; &#x110000; &#xD800;</p>").trim(), "&bogus; &#0; &#x110000; &#xD800;");
});

test("the snippet of an HTML-only message shows decoded text", () => {
	assert.equal(buildSnippet(null, "<div>Hi Sam,</div><div>It&#8217;s ready &#8212; see &amp;lt;attached&amp;gt;.</div>"), "Hi Sam, It’s ready — see &lt;attached&gt;.");
});

const snippet = (html) => buildSnippet(null, html);

test("snippets decode numeric and common named entities", () => {
	assert.equal(snippet("Don&#8217;t miss&hellip; &#x1F600; &copy;"), "Don’t miss… \u{1F600} ©");
	assert.equal(snippet("a&nbsp;b &quot;c&quot; &#39;d&#39;"), "a b \"c\" 'd'");
});

test("an escaped entity in a snippet is decoded once, not twice", () => {
	assert.equal(snippet("&amp;lt;b&amp;gt; &amp;amp;"), "&lt;b&gt; &amp;");
});

test("unknown or invalid entities in a snippet are left as written", () => {
	assert.equal(snippet("&bogus; &constructor; &#0; &#xD800; &#99999999; AT&T"), "&bogus; &constructor; &#0; &#xD800; &#99999999; AT&T");
});

test("the shared htmlToReadableText keeps its small named-entity set for other callers", () => {
	assert.equal(htmlToReadableText("Don&#8217;t &hellip; &amp;lt;"), "Don\u2019t &hellip; &lt;");
});

test("deeply nested quote prefixes do not overflow the stack", () => {
	assert.doesNotThrow(() => getLatestEmailContent(">".repeat(100_000)));
	assert.doesNotThrow(() => buildSnippet(">".repeat(100_000), null));
});

test("repeated 'wrote:' markers do not overflow the stack", () => {
	assert.doesNotThrow(() => splitRepliedEmailContent("On a wrote:\n".repeat(20_000)));
	assert.doesNotThrow(() => buildSnippet("On a wrote:\n".repeat(20_000), null));
});

test("an oversized 'On ... wrote:' line stays ordinary text", () => {
	const longLine = `On a${" ".repeat(80_000)}b wrote:`;
	assert.equal(splitRepliedEmailContent(longLine).latestContent, longLine);
});

test("quotation depth is bounded and the remaining text survives", () => {
	let node = splitRepliedEmailContent(">".repeat(15) + "original");
	for (let i = 0; i < 8; i++) node = node.quotedContent[0];
	assert.equal(node.content, ">".repeat(7) + "original");
	assert.deepEqual(node.quotedContent, []);
});

test("normal replies still split", () => {
	const parts = splitRepliedEmailContent("Thanks!\n\nOn Mon, Jan 1, 2024 at 9:00 AM Bob <bob@example.com> wrote:\n> Hello\n> > older");
	assert.equal(parts.latestContent, "Thanks!");
	assert.equal(parts.quotedContent[0].content, "Hello");
	assert.equal(parts.quotedContent[0].quotedContent[0].content, "older");
});
