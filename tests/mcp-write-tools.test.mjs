import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("mcp-write-tools", `
	export { writeTools } from "./src/lib/mcp/mail/write-tools.ts";
	export { bulkLabelMatching } from "./src/lib/mcp/mail/label-actions.ts";
	export { prepareOutgoingHtml } from "./src/lib/mcp/mail/compose-utils.ts";
	export { cancelScheduledSend } from "./src/lib/email/scheduled.ts";
	export { processOutboundQueue } from "./src/lib/email/send.ts";
`);
const tools = new Map(app.writeTools.map((tool) => [tool.name, tool]));

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
		('me', 'me@one.test', 'h', 'Me', 'user', 1), ('other', 'other@one.test', 'h', 'Other', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
		('one', 'me', 'one.test', 'z1', 'active', 'cloudflare', 1), ('two', 'me', 'two.test', 'z2', 'active', 'cloudflare', 1), ('off', 'me', 'off.test', 'z3', 'active', 'none', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
		('box-a', 'me', 'one', 'me', 'personal', 1), ('box-b', 'me', 'two', 'work', 'personal', 1), ('box-off', 'me', 'off', 'me', 'personal', 1),
		('box-hidden', 'me', 'one', 'hidden', 'personal', 1), ('box-ro', 'other', 'one', 'readonly', 'shared', 1), ('box-team', 'other', 'one', 'team', 'shared', 1);
	INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('al', 'box-b', 'two', 'sales', 1);
	INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('ac1', 'box-ro', 'me', 'read_only', 1), ('ac2', 'box-team', 'me', 'full_access', 1);
	INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES
		('f-news', 'me', 'box-a', 'News', '#2563eb', 1), ('f-bills', 'me', 'box-a', 'Bills', '#2563eb', 1), ('f-work', 'me', 'box-b', 'Projects', '#2563eb', 1);
`;

async function setup(t, { mailboxes = ["box-a", "box-b"], send } = {}) {
	const { env, sqlite } = await newDatabase(t, SEED);
	const sent = [];
	env.BUCKET = memoryBucket();
	env.EMAIL = { send: async (message) => { await send?.(message); sent.push(message); return { messageId: `out-${sent.length}@one.test` }; } };
	const queued = [];
	env.OUTBOUND_QUEUE = { send: async (message) => { queued.push(message); } };
	const user = { id: "me", email: "me@one.test", name: "Me", role: "user" };
	const context = () => ({ env, baseUrl: "https://mail.example", principal: { keyId: "key", user, scopes: [], mailboxIds: mailboxes } });
	const call = (name, args) => {
		const tool = tools.get(name);
		return tool.run(context(), tool.inputSchema.parse(args));
	};
	const get = (id, columns = "*") => sqlite.prepare(`SELECT ${columns} FROM messages WHERE id = ?`).get(id);
	const add = (id, fields = {}) => {
		const row = { id, user_id: "me", mailbox_id: "box-a", direction: "inbound", from_addr: "Bob <bob@ext.test>", to_addr: "me@one.test", subject: "Hello", text_body: "Original text", status: "received", provider_message_id: `<${id}@ext.test>`, thread_id: `t-${id}`, created_at: 100, ...fields };
		const names = Object.keys(row);
		sqlite.prepare(`INSERT INTO messages (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(row));
	};
	const attach = async (messageId, id, content = "file", fields = {}) => {
		await env.BUCKET.put(`k/${id}`, content);
		const row = { id, message_id: messageId, filename: `${id}.txt`, content_type: "text/plain", size: content.length, r2_key: `k/${id}`, disposition: "attachment", content_id: null, created_at: 1, ...fields };
		sqlite.prepare(`INSERT INTO message_attachments (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
	};
	const count = (where = "1 = 1") => sqlite.prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`).get().n;
	return { env, sqlite, sent, queued, context, call, get, add, attach, count };
}

const mail = { to: "bob@ext.test", subject: "Hi", body: "<p>Hello &amp; welcome</p>" };

test("every tool has a scope, a closed schema and a unique name", () => {
	assert.equal(tools.size, 13);
	for (const tool of tools.values()) {
		assert.ok(["mcp:send", "mcp:draft", "mcp:organize"].includes(tool.scope));
		assert.equal(tool.inputSchema.safeParse({ nonsense: 1 }).error?.issues.some((issue) => issue.code === "unrecognized_keys"), true, tool.name);
		assert.equal(tool.annotations.destructiveHint, tool.scope === "mcp:send" || tool.name === "delete_draft");
	}
});

test("an alias picks its mailbox, and the result names the sender", async (t) => {
	const { call, sent, get } = await setup(t);
	const result = await call("send_email", { ...mail, from: "Sales@two.test" });
	assert.equal(result.status, "sent");
	assert.equal(result.from, "sales@two.test");
	assert.equal(result.mailbox, "work@two.test");
	assert.equal(result.url, `https://mail.example/sent/${result.message_id}`);
	assert.equal(sent.length, 1);
	assert.match(sent[0].from, /<?sales@two\.test>?$/);
	assert.deepEqual(sent[0].to, ["bob@ext.test"]);
	assert.equal(sent[0].text, "Hello & welcome");
	assert.equal(get(result.message_id).mailbox_id, "box-b");
	assert.equal(get(result.message_id).status, "sent");
});

test("an unclear, foreign or read-only sender sends nothing", async (t) => {
	const { call, sent, count } = await setup(t, { mailboxes: ["box-a", "box-b", "box-ro"] });
	await assert.rejects(call("send_email", mail), /Choose a mailbox.*me@one\.test.*work@two\.test/);
	await assert.rejects(call("send_email", { ...mail, from: "hidden@one.test" }), /not available/);
	await assert.rejects(call("send_email", { ...mail, from: "ceo@ext.test" }), /not available/);
	await assert.rejects(call("send_email", { ...mail, from: "readonly@one.test" }), /not send from it/);
	await assert.rejects(call("create_draft", { ...mail, from: "readonly@one.test" }), /not send from it/);
	await assert.rejects(call("send_email", { ...mail, from: "sales@two.test", mailbox: "me@one.test" }), /does not belong/);
	assert.equal(sent.length, 0);
	assert.equal(count(), 0);
});

test("line breaks, bad addresses and too many recipients are refused", async (t) => {
	const { call, sent, count } = await setup(t, { mailboxes: ["box-a"] });
	const bad = [
		{ subject: "Hi\r\nBcc: evil@ext.test" }, { to: "bob@ext.test\r\nBcc: evil@ext.test" }, { cc: ["Bob\n <bob@ext.test>"] }, { to: "Bob" }, { to: "" }, { subject: " " }, { body: "<p> </p>" },
		{ bcc: Array.from({ length: 50 }, (_, index) => `u${index}@ext.test`) }, { scheduled_at: "tomorrow" }, { scheduled_at: "2020-01-01T00:00:00Z" },
	];
	for (const change of bad) await assert.rejects(call("send_email", { ...mail, ...change }), (error) => error.constructor.name === "MailToolError", JSON.stringify(change));
	assert.equal(sent.length, 0);
	assert.equal(count(), 0);
	const result = await call("send_email", { ...mail, to: "\"Doe, Bob\" <bob@ext.test>, ann@ext.test", cc: ["ANN@ext.test", "cy@ext.test"] });
	assert.deepEqual(result.to, ["\"Doe, Bob\" <bob@ext.test>", "ann@ext.test"]);
	assert.deepEqual(result.cc, ["cy@ext.test"]);
});

test("outgoing HTML is cleaned and plain prose keeps its lines", async (t) => {
	const clean = app.prepareOutgoingHtml(`<style>p{color:red}</style><p onclick="x()">Hi <a href="java&#10;script:x()">a</a> <a href="https://e.test/x">b</a><script>alert(1)</script><img src="cid:logo" onerror=x></p><ul><li>one</li><li>two</li></ul><form action="https://e.test"><input>kept</form><svg><script>1</script></svg>`);
	assert.doesNotMatch(clean.html, /script|onclick|onerror|<form|<svg|<input/);
	assert.match(clean.html, /<style>p\{color:red\}<\/style>.*src="cid:logo"/s);
	assert.equal(clean.text, "Hi a b (https://e.test/x)\n\n- one\n- two\nkept");
	const { call, sent } = await setup(t, { mailboxes: ["box-a"] });
	await call("send_email", { ...mail, body: "Hi Bob,\n\nA < B & C" });
	assert.equal(sent[0].html, "<div>Hi Bob,<br><br>A &lt; B &amp; C</div>");
	assert.equal(sent[0].text, "Hi Bob,\n\nA < B & C");
	await call("send_email", { ...mail, body: "<b>x</b>", body_format: "text" });
	assert.equal(sent[1].html, "<div>&lt;b&gt;x&lt;/b&gt;</div>");
});

test("a reply is threaded, comes from the address that got the mail, and reply_all keeps the others", async (t) => {
	const { call, sent, add, get } = await setup(t);
	add("m1", { mailbox_id: "box-b", to_addr: "sales@two.test, ann@ext.test", cc_addr: "work@two.test, cy@ext.test", references_header: "<root@ext.test>" });
	const single = await call("send_email", { reply_to_message_id: "m1", body: "Yes" });
	assert.deepEqual([single.from, single.to, single.cc, single.subject, single.thread_id], ["sales@two.test", ["bob@ext.test"], [], "Re: Hello", "t-m1"]);
	assert.equal(sent[0].headers["In-Reply-To"], "<m1@ext.test>");
	assert.equal(sent[0].headers.References, "<root@ext.test> <m1@ext.test>");
	const all = await call("send_email", { reply_to_message_id: "m1", reply_all: true, cc: "new@ext.test", body: "Yes" });
	assert.deepEqual([all.to, all.cc], [["bob@ext.test"], ["ann@ext.test", "cy@ext.test", "new@ext.test"]]);
	const followUp = await call("send_email", { reply_to_message_id: single.message_id, body: "And?" });
	assert.deepEqual([followUp.to, followUp.from, followUp.subject], [["bob@ext.test"], "sales@two.test", "Re: Hello"]);
	assert.equal(get(all.message_id).thread_id, "t-m1");

	await assert.rejects(call("send_email", { reply_to_message_id: "m1", from: "me@one.test", body: "Yes" }), /belongs to work@two\.test/);
	add("s1", { status: "spam" });
	add("s2", { status: "trash" });
	add("h1", { mailbox_id: "box-hidden" });
	for (const id of ["s1", "s2", "h1"]) await assert.rejects(call("send_email", { reply_to_message_id: id, body: "Yes" }), /Spam|Trash|not found/);
	assert.equal(sent.length, 3);
});

test("an idempotency key sends once, also for concurrent calls and after a failure", async (t) => {
	let fail = true;
	const { call, sent, count } = await setup(t, { mailboxes: ["box-a"], send: async () => { if (fail) throw new Error("Recipient address rejected"); } });
	const args = { ...mail, idempotency_key: "key-12345" };
	await assert.rejects(call("send_email", args), /NOT sent: Recipient address rejected\..*failed/);
	assert.equal(count("status = 'failed'"), 1);
	fail = false;
	const outcomes = await Promise.allSettled([call("send_email", args), call("send_email", args), call("send_email", args)]);
	assert.equal(sent.length, 1);
	assert.ok(outcomes.some((item) => item.value?.status === "sent"));
	const repeated = await call("send_email", args);
	assert.equal(repeated.status, "already_sent");
	assert.equal(sent.length, 1);
	await assert.rejects(call("send_email", { ...args, subject: "Different" }), /already used/);
	assert.equal(sent.length, 1);
});

test("a dropped connection is reported as unknown and is not retried", async (t) => {
	const { call, sent } = await setup(t, { mailboxes: ["box-a"], send: async () => { throw new TypeError("fetch failed", { cause: new Error("reset") }); } });
	const args = { ...mail, idempotency_key: "key-12345" };
	await assert.rejects(call("send_email", args), /not known whether.*Do NOT send it again/);
	await assert.rejects(call("send_email", args), /without a known outcome/);
	assert.equal(sent.length, 0);
});

test("mail that left counts as sent although bookkeeping failed afterwards", async (t) => {
	const { call, sent, sqlite, get } = await setup(t, { mailboxes: ["box-a"] });
	sqlite.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_logs WHEN NEW.action = 'email.send' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
	const result = await call("send_email", mail);
	assert.equal(sent.length, 1);
	assert.equal(result.status, "sent");
	assert.equal(get(result.message_id).status, "sent");
	const draft = await call("create_draft", { ...mail, subject: "Other" });
	assert.equal((await call("send_draft", { draft_id: draft.draft_id })).status, "sent");
	assert.equal(get(draft.draft_id).status, "trash");
	assert.equal(sent.length, 2);
});

test("a domain without a sending provider and scheduled mail report what happened", async (t) => {
	const { call, sent, queued, get } = await setup(t, { mailboxes: ["box-a", "box-off"] });
	await assert.rejects(call("send_email", { ...mail, from: "me@off.test" }), /NOT sent: Sending is not set up/);
	const at = new Date(Date.now() + 3_600_000).toISOString();
	const result = await call("send_email", { ...mail, from: "me@one.test", scheduled_at: at });
	assert.deepEqual([result.status, result.scheduled_at, result.url], ["scheduled", at, `https://mail.example/scheduled/${result.message_id}`]);
	assert.equal(get(result.message_id).status, "queued");
	assert.equal(queued.length, 1);
	assert.equal(sent.length, 0);
});

test("attachments come from allowed messages and base64 only", async (t) => {
	const { call, sent, add, attach } = await setup(t, { mailboxes: ["box-a"] });
	add("m1");
	await attach("m1", "a1", "stored");
	add("h1", { mailbox_id: "box-hidden" });
	await attach("h1", "a2");
	const args = { ...mail, attachments: [{ message_id: "m1", attachment_id: "a1" }, { filename: "../x.txt", content_type: "text/plain", content_base64: btoa("inline") }] };
	await call("send_email", args);
	assert.deepEqual(sent[0].attachments.map((file) => [file.filename, new TextDecoder().decode(file.content)]), [["a1.txt", "stored"], [".._x.txt", "inline"]]);
	for (const attachment of [{ message_id: "h1", attachment_id: "a2" }, { message_id: "m1", attachment_id: "a2" }, { filename: "x", content_base64: "%%" }]) {
		await assert.rejects(call("send_email", { ...mail, attachments: [attachment] }), /not found|not valid/);
	}
	assert.equal(sent.length, 1);
});

test("drafts are created, changed field by field and deleted", async (t) => {
	const { call, sent, add, get, attach, sqlite, env } = await setup(t);
	add("m1");
	const draft = await call("create_draft", { reply_to_message_id: "m1", body: "Draft", attachments: [{ filename: "a.txt", content_base64: btoa("a") }] });
	assert.deepEqual([draft.revision, draft.to, draft.subject, draft.attachments], [1, ["bob@ext.test"], "Re: Hello", 1]);
	const stored = get(draft.draft_id);
	assert.deepEqual([stored.status, stored.in_reply_to, stored.references_header, stored.thread_id], ["draft", "<m1@ext.test>", "<m1@ext.test>", "t-m1"]);
	assert.equal(sqlite.prepare("SELECT origin FROM agent_draft_metadata WHERE draft_id = ?").get(draft.draft_id).origin, "mcp");

	const updated = await call("update_draft", { draft_id: draft.draft_id, expected_revision: 1, cc: "ann@ext.test" });
	assert.deepEqual([updated.revision, updated.attachments, updated.cc], [2, 1, ["ann@ext.test"]]);
	assert.equal(get(draft.draft_id).text_body, "Draft");
	await assert.rejects(call("update_draft", { draft_id: draft.draft_id, expected_revision: 1, subject: "x" }), /changed meanwhile/);
	await assert.rejects(call("update_draft", { draft_id: draft.draft_id, from: "work@two.test" }), /does not belong/);
	await assert.rejects(call("update_draft", { draft_id: draft.draft_id }), /at least one field/);
	await call("update_draft", { draft_id: draft.draft_id, cc: "", body: "" });
	assert.deepEqual([get(draft.draft_id).cc_addr, get(draft.draft_id).text_body, get(draft.draft_id).subject], [null, null, "Re: Hello"]);

	add("hand", { direction: "outbound", status: "draft", from_addr: "me@one.test", to_addr: "bo", provider_message_id: null });
	await attach("hand", "a1");
	assert.deepEqual((({ revision, attachments }) => [revision, attachments])(await call("update_draft", { draft_id: "hand", subject: "New" })), [2, 1]);

	add("theirs", { user_id: "other", mailbox_id: "box-team", direction: "outbound", status: "draft", from_addr: "team@one.test" });
	for (const [name, args] of [["update_draft", { subject: "x" }], ["delete_draft", {}], ["send_draft", {}]]) await assert.rejects(call(name, { draft_id: "theirs", ...args }), /not found/);
	await assert.rejects(call("delete_draft", { draft_id: "m1" }), /not found among your drafts/);
	await call("delete_draft", { draft_id: draft.draft_id });
	assert.equal(get(draft.draft_id), undefined);
	assert.deepEqual([...env.BUCKET.objects.keys()], ["k/a1"]);
	assert.equal(sent.length, 0);
});

test("send_draft delivers once under concurrent and repeated calls", async (t) => {
	const { call, sent, get } = await setup(t);
	const draft = await call("create_draft", { ...mail, from: "sales@two.test", attachments: [{ filename: "a.txt", content_base64: btoa("a") }] });
	await assert.rejects(call("send_draft", { draft_id: draft.draft_id, expected_revision: 7 }), /changed since/);
	const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => call("send_draft", { draft_id: draft.draft_id })));
	assert.equal(sent.length, 1);
	assert.equal(outcomes.filter((item) => item.value?.status === "sent").length, 1);
	assert.equal(sent[0].attachments.length, 1);
	assert.equal(get(draft.draft_id).status, "trash");
	const again = await call("send_draft", { draft_id: draft.draft_id });
	assert.equal(again.status, "already_sent");
	assert.equal(again.message_id, outcomes.find((item) => item.value?.status === "sent").value.message_id);
	assert.equal(sent.length, 1);
});

test("send_draft handles hand-written, incomplete, foreign and refused drafts", async (t) => {
	let fail = true;
	const { call, sent, add, get, sqlite } = await setup(t, { mailboxes: ["box-a", "box-team"], send: async () => { if (fail) throw new Error("Rejected by policy"); } });
	const hand = { direction: "outbound", status: "draft", from_addr: "me@one.test", to_addr: "bob@ext.test", provider_message_id: null, thread_id: null };
	add("hand", hand);
	add("empty", { ...hand, to_addr: "", subject: null });
	add("theirs", { ...hand, user_id: "other", mailbox_id: "box-team", from_addr: "team@one.test" });
	await assert.rejects(call("send_draft", { draft_id: "empty" }), /needs a recipient and a subject/);
	await assert.rejects(call("send_draft", { draft_id: "theirs" }), /not found/);
	await assert.rejects(call("send_draft", { draft_id: "hand" }), /NOT sent: Rejected by policy/);
	assert.equal(get("hand").status, "draft");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM agent_draft_metadata").get().n, 0);
	fail = false;
	assert.equal((await call("send_draft", { draft_id: "hand" })).status, "sent");
	assert.equal(sent.length, 1);
	assert.equal(get("theirs").status, "draft");
});

test("forwards keep attachments, one mail per message, and report each failure", async (t) => {
	const { call, sent, add, attach, env } = await setup(t, { send: async (message) => { if (message.subject.includes("Second")) throw new Error("Refused"); } });
	add("m1", { html_body: "<p>Rich <img src=\"cid:logo\"></p><script>x</script>" });
	await attach("m1", "a1", "one");
	await attach("m1", "a2", "png", { disposition: "inline", content_id: "logo" });
	add("m2", { mailbox_id: "box-b", to_addr: "work@two.test", subject: "Second" });
	add("m3", { mailbox_id: "box-b", to_addr: "work@two.test", subject: "Third" });
	const result = await call("forward_emails", { message_ids: ["m1", "m2", "m3"], to: "ann@ext.test", note: "See below" });
	assert.deepEqual([result.sent, result.failed], [2, 1]);
	assert.deepEqual(result.results.map((item) => item.status), ["sent", "failed", "sent"]);
	assert.deepEqual(result.results.map((item) => item.from), ["me@one.test", undefined, "work@two.test"]);
	assert.equal(sent[0].subject, "Fwd: Hello");
	assert.match(sent[0].html, /^<div>See below<\/div><br><div class="cmail-quote" data-cmail-quote="1"><div>-+ Forwarded message -+<br>From: Bob &lt;bob@ext\.test&gt;.*Rich/s);
	assert.doesNotMatch(sent[0].html, /<script/);
	assert.match(sent[0].text, /^See below\n\n-+ Forwarded message/);
	assert.deepEqual(sent[0].attachments.map((file) => [file.filename, file.disposition]), [["a1.txt", "attachment"], ["a2.txt", "inline"]]);

	await assert.rejects(call("forward_emails", { message_ids: ["m1", "nope"], to: "ann@ext.test" }), /Nothing was forwarded.*nope/);
	env.BUCKET.objects.delete("k/a1");
	const lost = await call("forward_emails", { message_ids: ["m1"], to: "ann@ext.test" });
	assert.match(lost.results[0].error, /could not be read/);
	assert.equal(sent.length, 2);
});

test("a label moves mail, and two labels on one message are refused", async (t) => {
	const { call, add, get, sqlite } = await setup(t);
	add("m1");
	add("m2", { mailbox_id: "box-b" });
	add("d1", { direction: "outbound", status: "draft" });
	add("q1", { direction: "outbound", status: "queued" });
	const applied = await call("apply_labels_to_emails", { message_ids: ["m1", "gone"], label_names: ["news", "starred"] });
	assert.deepEqual([applied.updated, applied.missing, applied.results[0].labels], [1, ["gone"], ["f-news", "UNREAD", "STARRED"]]);
	assert.deepEqual([get("m1").folder_id, get("m1").starred], ["f-news", 1]);
	await assert.rejects(call("apply_labels_to_emails", { message_ids: ["m1"], label_names: ["News", "Bills"] }), /only one/);
	await assert.rejects(call("apply_labels_to_emails", { message_ids: ["m1", "m2"], label_names: ["Bills"] }), /does not exist/);
	assert.equal(get("m1").folder_id, "f-news");
	const both = await call("apply_labels_to_emails", { message_ids: ["m1", "m2"], label_names: ["Bills"], create_missing: true });
	assert.deepEqual([both.updated, both.created_labels], [2, ["Bills"]]);
	assert.equal(sqlite.prepare("SELECT mailbox_id FROM folders WHERE id = ?").get(get("m2").folder_id).mailbox_id, "box-b");
	assert.equal((await call("batch_modify_email", { message_ids: ["m1", "m2"], remove_label_ids: ["f-bills", "UNREAD"] })).updated, 2);
	assert.deepEqual([get("m1").folder_id, get("m1").read, get("m2").folder_id !== null, get("m2").read], [null, 1, true, 1]);
	for (const id of ["d1", "q1"]) await assert.rejects(call("archive_emails", { message_ids: ["m1", id] }), /cannot be moved/);
	assert.equal(get("m1").status, "received");
	await assert.rejects(call("batch_modify_email", { message_ids: ["m1"], add_label_ids: ["SENT"] }), /cannot be added/);
	await assert.rejects(call("batch_modify_email", { message_ids: ["m1"], add_label_ids: ["ARCHIVE", "f-news"] }), /only one place/);
});

test("archive, trash and restore follow the app's rules", async (t) => {
	const { call, add, get, sqlite } = await setup(t);
	add("m1", { folder_id: "f-news", snoozed_until: 9_999_999_999 });
	add("s1", { direction: "outbound", status: "sent" });
	await call("archive_emails", { message_ids: ["m1", "s1"] });
	assert.deepEqual([get("m1").status, get("m1").folder_id, get("s1").status], ["archived", null, "archived"]);
	assert.deepEqual(sqlite.prepare("SELECT action, metadata FROM audit_logs WHERE message_id = 'm1'").all().map((row) => [row.action, JSON.parse(row.metadata).bulkAction]), [["email.delete", "archive"]]);
	await call("delete_emails", { message_ids: ["m1", "s1"] });
	assert.deepEqual([get("m1").status, get("s1").status], ["trash", "trash"]);
	await call("batch_modify_email", { message_ids: ["m1", "s1"], remove_label_ids: ["TRASH"] });
	assert.deepEqual([get("m1").status, get("m1").snoozed_until, get("s1").status], ["received", null, "sent"]);
	await call("batch_modify_email", { message_ids: ["m1"], remove_label_ids: ["INBOX"] });
	assert.equal(get("m1").status, "archived");
});

test("moving in and out of spam trains the filter", async (t) => {
	const { call, add, get, sqlite } = await setup(t);
	add("m1");
	add("m2");
	add("s1", { direction: "outbound", status: "sent" });
	const feedback = () => sqlite.prepare("SELECT message_id, classification FROM spam_feedback ORDER BY message_id").all().map((row) => [row.message_id, row.classification]);
	await assert.rejects(call("batch_modify_email", { message_ids: ["m1", "s1"], add_label_ids: ["SPAM"] }), /only received mail/);
	assert.deepEqual(feedback(), []);
	await call("batch_modify_email", { message_ids: ["m1", "m2"], add_label_ids: ["SPAM"] });
	assert.deepEqual([get("m1").status, feedback()], ["spam", [["m1", "spam"], ["m2", "spam"]]]);
	await call("batch_modify_email", { message_ids: ["m1"], add_label_ids: ["f-news"] });
	await call("delete_emails", { message_ids: ["m2"] });
	assert.deepEqual([get("m1").status, get("m1").folder_id, get("m2").status], ["received", "f-news", "trash"]);
	assert.deepEqual(feedback(), [["m1", "ham"], ["m2", "spam"]]);
});

test("a read-only shared mailbox can be marked read but not reorganised", async (t) => {
	const { call, add, get } = await setup(t, { mailboxes: ["box-a", "box-ro"] });
	add("m1", { mailbox_id: "box-ro", user_id: "other" });
	add("m2");
	for (const [name, args] of [["archive_emails", {}], ["delete_emails", {}], ["batch_modify_email", { add_label_ids: ["SPAM"] }]]) await assert.rejects(call(name, { message_ids: ["m2", "m1"], ...args }), /cannot change messages in readonly/);
	await assert.rejects(call("bulk_label_matching_emails", { mailbox: "readonly@one.test", query: "Hello", add_labels: ["ARCHIVE"] }), /cannot change/);
	await assert.rejects(call("create_label", { mailbox: "readonly@one.test", name: "X" }), /cannot change labels/);
	assert.deepEqual([get("m1").status, get("m2").status], ["received", "received"]);
	assert.equal((await call("batch_modify_email", { message_ids: ["m1"], remove_label_ids: ["UNREAD"] })).updated, 1);
	assert.equal(get("m1").read, 1);
});

test("labels are created once and take the nearest colour", async (t) => {
	const { call, sqlite } = await setup(t);
	await assert.rejects(call("create_label", { name: "New" }), /Choose a mailbox/);
	const first = await call("create_label", { name: "New", mailbox: "me@one.test", color: "#ff0000" });
	assert.deepEqual([first.created, first.color, first.url], [true, "#dc2626", `https://mail.example/folders/${first.label_id}`]);
	const second = await call("create_label", { name: " new ", mailbox: "me@one.test" });
	assert.deepEqual([second.created, second.label_id, second.color], [false, first.label_id, "#dc2626"]);
	await assert.rejects(call("create_label", { name: "Inbox", mailbox: "me@one.test" }), /built-in/);
	const coloured = await call("set_label_color", { label: "projects", color: "Green" });
	assert.deepEqual([coloured.color, coloured.mailbox], ["#16a34a", "work@two.test"]);
	await assert.rejects(call("set_label_color", { label: "projects", color: "beige" }), /Blue \(#2563eb\)/);
	await call("create_label", { name: "News", mailbox: "work@two.test" });
	await assert.rejects(call("set_label_color", { label: "News", color: "red" }), /several mailboxes/);
	assert.equal(sqlite.prepare("SELECT color FROM folders WHERE id = 'f-news'").get().color, "#2563eb");
});

test("bulk labelling previews, stops at the cap and finishes on repeated calls", async (t) => {
	const { call, add, context, count, get } = await setup(t);
	for (let index = 0; index < 1_000; index++) add(`n${String(index).padStart(4, "0")}`, { subject: "Digest", from_addr: "news@ext.test" });
	add("other", { subject: "Else" });
	add("elsewhere", { subject: "Digest", mailbox_id: "box-b" });
	add("draft", { subject: "Digest", direction: "outbound", status: "draft" });
	const args = { mailbox: "me@one.test", query: "subject:Digest", add_labels: ["News"] };
	const preview = await call("bulk_label_matching_emails", { ...args, dry_run: true });
	assert.deepEqual([preview.matched, preview.would_change, preview.samples.length, count("folder_id IS NOT NULL")], [1_001, 1_000, 5, 0]);
	// The label does not change what subject:Digest matches, so progress must not depend on the search.
	const first = await app.bulkLabelMatching(context(), args, 600);
	assert.deepEqual([first.changed, first.remaining], [600, 400]);
	const second = await app.bulkLabelMatching(context(), args, 600);
	assert.deepEqual([second.matched, second.changed, second.remaining], [1_001, 400, 0]);
	assert.equal((await call("bulk_label_matching_emails", args)).changed, 0);
	assert.equal(count("folder_id = 'f-news'"), 1_000);
	assert.deepEqual([get("other").folder_id, get("elsewhere").folder_id, get("draft").status], [null, null, "draft"]);
	// Here the change removes messages from the search while it runs.
	const read = await call("bulk_label_matching_emails", { mailbox: "me@one.test", query: "is:unread subject:Digest", remove_labels: ["UNREAD", "News"] });
	assert.deepEqual([read.remaining, count("read = 0 AND mailbox_id = 'box-a' AND subject = 'Digest' AND status = 'received'"), count("folder_id = 'f-news'")], [0, 0, 0]);
	await assert.rejects(call("bulk_label_matching_emails", { ...args, mailbox: undefined }), /Choose a mailbox/);
	assert.equal(tools.get("bulk_label_matching_emails").inputSchema.safeParse({ ...args, query: "  " }).success, false);
	await assert.rejects(call("bulk_label_matching_emails", { ...args, add_labels: ["SPAM"] }), /in bulk/);
});

test("a write that fails after the provider accepted locks the delivery instead of allowing another", async (t) => {
	const { call, sent, sqlite, add } = await setup(t, { mailboxes: ["box-a"] });
	// The provider's id cannot be stored, so nothing in the database shows the acceptance.
	sqlite.exec("CREATE TRIGGER lost_update BEFORE UPDATE OF provider_message_id ON messages WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
	const args = { ...mail, idempotency_key: "key-12345" };
	await assert.rejects(call("send_email", args), (error) => /not known whether/.test(error.message) && !/NOT sent/.test(error.message));
	const draft = await call("create_draft", { ...mail, subject: "Draft" });
	add("hand", { direction: "outbound", status: "draft", from_addr: "me@one.test", to_addr: "bob@ext.test", subject: "Hand", provider_message_id: null });
	for (const id of [draft.draft_id, "hand"]) await assert.rejects(call("send_draft", { draft_id: id }), /not known whether/);
	assert.equal(sent.length, 3);

	sqlite.exec("DROP TRIGGER lost_update");
	await assert.rejects(call("send_email", args), /not sent again/);
	for (const id of [draft.draft_id, "hand"]) await assert.rejects(call("send_draft", { draft_id: id }), /not sent again/);
	assert.equal(sent.length, 3);

	// Every write after the acceptance fails, so the copy is still queued.
	sqlite.exec("CREATE TRIGGER no_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
	await assert.rejects(call("send_email", { ...mail, subject: "Queued", idempotency_key: "key-67890" }), /not known whether/);
	sqlite.exec("DROP TRIGGER no_update");
	await assert.rejects(call("send_email", { ...mail, subject: "Queued", idempotency_key: "key-67890" }), /not sent again/);
	assert.equal(sent.length, 4);
});

test("a provider's own failure is unknown, its refusal is not", async (t) => {
	let message = "";
	const { call } = await setup(t, { mailboxes: ["box-a"], send: async () => { throw new Error(message); } });
	const cases = [["Resend: request failed (503)", /not known/], ["Internal server error", /not known/], ["Network connection lost.", /not known/], ["550 5.1.1 user unknown", /NOT sent: 550/], ["Resend: request failed (422)", /NOT sent/]];
	for (const [index, [text, expected]] of cases.entries()) {
		message = text;
		await assert.rejects(call("send_email", { ...mail, subject: `Case ${index}` }), expected, text);
	}
});

test("an approval that cannot be recorded does not hide a sent draft", async (t) => {
	const { call, sent, sqlite, get } = await setup(t, { mailboxes: ["box-a"] });
	const draft = await call("create_draft", mail);
	sqlite.exec("CREATE TRIGGER no_sent BEFORE UPDATE ON agent_send_approvals WHEN NEW.status = 'sent' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
	const result = await call("send_draft", { draft_id: draft.draft_id });
	assert.equal(result.status, "sent");
	assert.equal(get(result.message_id).status, "sent");
	sqlite.exec("DROP TRIGGER no_sent");
	assert.equal((await call("send_draft", { draft_id: draft.draft_id })).status, "already_sent");
	assert.equal(sent.length, 1);
});

test("angle brackets in prose survive, in HTML too", async (t) => {
	const { call, sent, add } = await setup(t, { mailboxes: ["box-a"] });
	const prose = "Hi,\n\nWrite to <ann@ext.test> or <https://e.test/a?b=1>.\nIt returns List<string> or Map<Object, Title>.";
	await call("send_email", { ...mail, body: prose });
	assert.equal(sent[0].text, prose);
	assert.equal(sent[0].html, "<div>Hi,<br><br>Write to &lt;ann@ext.test&gt; or &lt;https://e.test/a?b=1&gt;.<br>It returns List&lt;string&gt; or Map&lt;Object, Title&gt;.</div>");
	await call("send_email", { ...mail, body: "<p>Write to <ann@ext.test> or <https://e.test/a?b=1></p><p><a href=\"https://e.test\">Link</a></p>" });
	assert.equal(sent[1].html, "<p>Write to &lt;ann@ext.test&gt; or &lt;https://e.test/a?b=1&gt;</p><p><a href=\"https://e.test\">Link</a></p>");
	assert.equal(sent[1].text, "Write to <ann@ext.test> or <https://e.test/a?b=1>\n\nLink (https://e.test)");
	add("m1");
	await call("forward_emails", { message_ids: ["m1"], to: "ann@ext.test", note: "Ask <bob@ext.test>\nToday" });
	assert.match(sent[2].html, /^<div>Ask &lt;bob@ext\.test&gt;<br>Today<\/div>/);
	assert.match(sent[2].text, /^Ask <bob@ext\.test>\nToday/);
});

test("a repeated call reports scheduled, cancelled, failed or sent mail as it is now", async (t) => {
	let fail = false;
	const { call, sent, queued, env, get, sqlite } = await setup(t, { mailboxes: ["box-a"], send: async () => { if (fail) throw new Error("Refused"); } });
	const at = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z/, "Z");
	const schedule = async (subject) => {
		const { draft_id: id } = await call("create_draft", { ...mail, subject, scheduled_at: at });
		return { id, first: await call("send_draft", { draft_id: id }) };
	};
	const { id, first } = await schedule("One");
	assert.equal(first.status, "scheduled");
	const waiting = await call("send_draft", { draft_id: id });
	assert.deepEqual([waiting.status, waiting.scheduled_at, waiting.url], ["scheduled", at.replace("Z", ".000Z"), first.url]);

	assert.equal(await app.cancelScheduledSend(app.getDb(env), first.message_id), true);
	const cancelled = await call("send_draft", { draft_id: id });
	assert.deepEqual([cancelled.status, cancelled.draft_id], ["cancelled", first.message_id]);
	assert.equal(sent.length, 0);
	assert.equal((await call("send_draft", { draft_id: cancelled.draft_id })).status, "sent");
	assert.equal(sent.length, 1);
	assert.equal((await call("send_draft", { draft_id: cancelled.draft_id })).status, "already_sent");

	const args = { ...mail, subject: "Two", scheduled_at: at, idempotency_key: "key-12345" };
	const direct = await call("send_email", args);
	assert.equal((await call("send_email", args)).status, "scheduled");
	const run = async (messageId) => {
		sqlite.prepare("UPDATE outbound_jobs SET scheduled_at = 1 WHERE message_id = ?").run(messageId);
		await app.processOutboundQueue(env, { ...queued.find((item) => item.messageId === messageId), scheduledAt: new Date(1_000).toISOString() });
	};
	await run(direct.message_id);
	assert.deepEqual([(await call("send_email", args)).status, sent.length], ["already_sent", 2]);

	const third = await schedule("Three");
	fail = true;
	await assert.rejects(run(third.first.message_id), /Refused/);
	assert.equal(get(third.first.message_id).status, "failed");
	assert.equal((await call("send_draft", { draft_id: third.id })).status, "failed");
	assert.equal(sent.length, 2);
});

test("expected_revision is refused for a hand-written draft until it has one", async (t) => {
	const { call, sent, add, sqlite } = await setup(t, { mailboxes: ["box-a"] });
	add("hand", { direction: "outbound", status: "draft", from_addr: "me@one.test", to_addr: "bob@ext.test", provider_message_id: null });
	await assert.rejects(call("send_draft", { draft_id: "hand", expected_revision: 1 }), /no revision yet.*update_draft/);
	await assert.rejects(call("update_draft", { draft_id: "hand", expected_revision: 1, subject: "x" }), /no revision yet/);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM agent_draft_metadata").get().n, 0);
	const { revision } = await call("update_draft", { draft_id: "hand", subject: "Hello" });
	await assert.rejects(call("send_draft", { draft_id: "hand", expected_revision: revision - 1 }), /changed since/);
	assert.equal(sent.length, 0);
	assert.equal((await call("send_draft", { draft_id: "hand", expected_revision: revision })).status, "sent");
});

test("a bulk move with a star finishes when a failed send matches", async (t) => {
	const { call, add, get } = await setup(t, { mailboxes: ["box-a"] });
	add("ok");
	add("out", { direction: "outbound", status: "archived" });
	add("bad", { direction: "outbound", status: "failed", provider_message_id: null });
	for (const label of ["News", "INBOX"]) {
		const args = { query: "Hello", add_labels: [label, "STARRED"] };
		const preview = await call("bulk_label_matching_emails", { ...args, dry_run: true });
		const result = await call("bulk_label_matching_emails", args);
		assert.deepEqual([preview.matched, preview.would_change, result.changed, result.remaining], [3, 2, 2, 0], label);
		assert.equal((await call("bulk_label_matching_emails", args)).changed, 0);
	}
	assert.deepEqual([get("ok").status, get("ok").folder_id, get("out").status, get("bad").status, get("bad").starred], ["received", null, "sent", "failed", 0]);
});

test("a named alias answers, and reply_all leaves out the user's tagged address", async (t) => {
	const { call, add } = await setup(t);
	add("m1", { mailbox_id: "box-b", to_addr: "work@two.test, Work+shop@two.test, sa.les@two.test, ann@ext.test" });
	const reply = { reply_to_message_id: "m1", body: "Yes" };
	assert.equal((await call("send_email", { ...reply, mailbox: "sales@two.test" })).from, "sales@two.test");
	assert.equal((await call("send_email", { ...reply, mailbox: "box-b" })).from, "work@two.test");
	assert.deepEqual((await call("send_email", { ...reply, reply_all: true })).cc, ["ann@ext.test"]);
	add("m2", { mailbox_id: "box-b", to_addr: "sales+web@two.test" });
	assert.equal((await call("send_email", { ...reply, reply_to_message_id: "m2" })).from, "sales@two.test");
});

test("a bulk change with many labels stays within its share of D1's 100 parameters", async (t) => {
	const { call, add, env, sqlite, get } = await setup(t, { mailboxes: ["box-a"] });
	for (const id of ["f1", "f2", "f3"]) sqlite.prepare("INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES (?, 'me', 'box-a', ?, '#2563eb', 1)").run(id, id);
	add("m1", { folder_id: "f1" });
	add("m2", { status: "archived" });
	const bound = [];
	const prepare = env.DB.prepare.bind(env.DB);
	env.DB.prepare = (query) => {
		const statement = prepare(query);
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => {
			if (/from "messages"/.test(query)) bound.push(values.length);
			return bind(...values);
		};
		return statement;
	};
	const base = { query: "Hello", add_labels: ["STARRED", "UNREAD"] };
	for (const remove of [["ARCHIVE", "TRASH", "f1", "f2", "f3", "News"], ["ARCHIVE", "f1", "f2", "f3", "News", "Bills"]]) {
		bound.length = 0;
		await call("bulk_label_matching_emails", { ...base, remove_labels: remove });
		// The first query is the bare search, the others add this tool's own conditions.
		assert.ok(bound.length >= 3 && Math.max(...bound) - bound[0] <= 15, `${bound}`);
	}
	assert.deepEqual([get("m1").status, get("m1").folder_id, get("m2").status], ["received", null, "received"]);
});
