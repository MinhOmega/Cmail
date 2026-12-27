import assert from "node:assert/strict";
import test from "node:test";
import { memoryBucket } from "./helpers/memory-bucket.mjs";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("mcp-read", `
	export { readTools } from "./src/lib/mcp/mail/read-tools.ts";
	export { buildMailSearch } from "./src/lib/mcp/mail/search.ts";
	export { parseMailQuery, periodStart } from "./src/lib/mcp/mail/search-utils.ts";
	export { MailToolContentResult, MailToolError } from "./src/lib/mcp/mail/define.ts";
`);
const { readTools, parseMailQuery, periodStart, MailToolContentResult, MailToolError } = app;

const day = 86_400;
const now = Math.floor(Date.now() / 1000);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

// Ana owns "ana" (with an alias) and a second mailbox "shop"; "team" is shared with her by Ben; "ben" is his alone.
const seed = `
	INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
		('ana', 'ana@example.com', 'hash', 'Ana', 'user', 0, 1),
		('ben', 'ben@example.com', 'hash', 'Ben', 'admin', 1, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at) VALUES
		('d1', 'ben', 'example.com', 'zone-1', 'active', 'ses', 1, 1),
		('d2', 'ben', 'quiet.test', 'zone-2', 'active', 'none', 0, 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, type, use_all_domains, created_at) VALUES
		('mb-ana', 'ana', 'd1', 'ana', 'Ana', 'personal', 0, 1),
		('mb-shop', 'ana', 'd2', 'shop', 'Shop', 'personal', 0, 1),
		('mb-team', 'ben', 'd1', 'team', 'Team', 'shared', 0, 1),
		('mb-ben', 'ben', 'd1', 'ben', 'Ben', 'personal', 0, 1);
	INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('al1', 'mb-ana', 'd1', 'hello', 1);
	INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc', 'mb-team', 'ana', 'read_only', 1);
	INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES
		('f-bills', 'ana', 'mb-ana', 'Paid bills', '#ff0000', 1),
		('f-shop', 'ana', 'mb-shop', 'Orders', '#00ff00', 1);
`;

function user(id) {
	return id === "ana"
		? { id: "ana", email: "ana@example.com", name: "Ana", role: "user", isPrimaryAdmin: false, timeZone: null }
		: { id: "ben", email: "ben@example.com", name: "Ben", role: "admin", isPrimaryAdmin: true, timeZone: null };
}

async function setup(t, { mailboxIds = ["mb-ana", "mb-shop", "mb-team"], userId = "ana", timeZone = null } = {}) {
	const { env, sqlite } = await newDatabase(t, seed);
	env.BUCKET = memoryBucket();
	const insert = sqlite.prepare(`INSERT INTO messages (id, user_id, mailbox_id, direction, folder_id, from_addr, to_addr, cc_addr, subject, snippet, text_body, html_body, status, read, starred, thread_id, created_at)
		VALUES (@id, @user_id, @mailbox_id, @direction, @folder_id, @from_addr, @to_addr, @cc_addr, @subject, @snippet, @text_body, @html_body, @status, @read, @starred, @thread_id, @created_at)`);
	const mail = (id, fields = {}) => insert.run({
		id, user_id: "ana", mailbox_id: "mb-ana", direction: "inbound", folder_id: null, from_addr: "Zoe <zoe@acme.test>", to_addr: "ana@example.com", cc_addr: null,
		subject: `Subject ${id}`, snippet: null, text_body: `Body of ${id}`, html_body: null, status: "received", read: 0, starred: 0, thread_id: null, created_at: now - 100, ...fields,
	});
	const attach = async (id, messageId, filename, contentType, bytes) => {
		sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, ?, ?, ?, 'attachment', ?, 1)").run(id, messageId, filename, contentType, bytes.length, `k/${id}`);
		await env.BUCKET.put(`k/${id}`, bytes);
	};
	// A new context per call, as for each request: the mailbox list is cached on it.
	const call = async (name, args = {}) => {
		const tool = readTools.find((item) => item.name === name);
		const context = { env, baseUrl: "https://mail.example.com", principal: { keyId: "key", user: { ...user(userId), timeZone }, scopes: ["mcp:read"], mailboxIds } };
		return tool.run(context, tool.inputSchema.parse(args));
	};
	const found = async (query, extra = {}) => (await call("search_email_ids", { query, ...extra })).message_ids.sort();
	return { env, sqlite, mail, attach, call, found };
}

const rejectsWith = (promise, pattern) => assert.rejects(promise, (error) => {
	assert.ok(error instanceof MailToolError, `expected a MailToolError, got ${error}`);
	assert.match(error.message, pattern);
	return true;
});

test("the newest mail from a sender in a named mailbox comes first and says where it is", async (t) => {
	const { mail, call } = await setup(t);
	mail("old", { created_at: now - 3 * day });
	mail("new", { created_at: now - day });
	mail("bob", { from_addr: "bob@acme.test", created_at: now });
	mail("shop", { mailbox_id: "mb-shop", created_at: now });
	const result = await call("search_emails", { mailbox: "ana@example.com", query: "from:zoe" });
	assert.deepEqual(result.emails.map((email) => email.message_id), ["new", "old"]);
	assert.equal(result.emails[0].mailbox, "ana@example.com");
	assert.equal(result.emails[0].url, "https://mail.example.com/inbox/new");
	assert.deepEqual((await call("search_emails", { query: "from:zoe", max_results: 1 })).emails.map((email) => [email.message_id, email.mailbox]), [["shop", "shop@quiet.test"]]);
	// An alias address names its mailbox.
	assert.deepEqual((await call("search_emails", { mailbox: "hello@example.com", query: "from:zoe" })).searched_mailboxes, ["ana@example.com"]);
});

test("mail outside the allowed mailboxes looks the same as an id that does not exist", async (t) => {
	const { mail, call, found } = await setup(t, { mailboxIds: ["mb-ana", "mb-ben"] });
	mail("mine");
	mail("not-granted", { mailbox_id: "mb-shop" });
	mail("bens", { user_id: "ben", mailbox_id: "mb-ben", thread_id: "bens-thread" });
	mail("template", { status: "template", direction: "outbound" });
	assert.deepEqual(await found("in:anywhere"), ["mine"]);
	const errorOf = async (name, args) => call(name, args).then(() => assert.fail("should have thrown"), (error) => error.message);
	for (const name of ["read_email", "read_email_thread"]) {
		const unknown = (await errorOf(name, { message_id: "nothing" })).replace("nothing", "ID");
		for (const id of ["not-granted", "bens", "template"]) assert.equal((await errorOf(name, { message_id: id })).replace(id, "ID"), unknown);
	}
	assert.deepEqual((await call("batch_read_email", { message_ids: ["mine", "not-granted", "bens", "nothing"] })).not_found.sort(), ["bens", "not-granted", "nothing"]);
	assert.deepEqual((await call("batch_read_thread", { thread_ids: ["bens-thread", "nothing"] })).not_found, ["bens-thread", "nothing"]);
	await rejectsWith(call("search_emails", { mailbox: "ben@example.com" }), /not available to this connection/);
	assert.deepEqual((await call("list_mailboxes")).mailboxes.map((mailbox) => mailbox.address), ["ana@example.com"]);
});

test("someone else's draft in a shared mailbox stays hidden everywhere", async (t) => {
	const { sqlite, mail, call, found } = await setup(t);
	mail("team-mail", { user_id: "ben", mailbox_id: "mb-team", thread_id: "tt" });
	mail("ben-draft", { user_id: "ben", mailbox_id: "mb-team", direction: "outbound", status: "draft", thread_id: "tt", read: 1 });
	mail("my-draft", { direction: "outbound", status: "draft", read: 1 });
	sqlite.exec("INSERT INTO agent_draft_metadata (draft_id, mailbox_id, origin, revision, created_at) VALUES ('my-draft', 'mb-ana', 'mcp', 4, 1)");
	assert.deepEqual(await found("in:anywhere"), ["my-draft", "team-mail"]);
	assert.deepEqual(await found("in:draft"), ["my-draft"]);
	const { drafts } = await call("list_drafts");
	assert.deepEqual(drafts.map((draft) => [draft.message_id, draft.revision]), [["my-draft", 4]]);
	assert.equal(drafts[0].url, "https://mail.example.com/drafts/my-draft");
	assert.equal((await call("read_email", { message_id: "my-draft" })).revision, 4);
	assert.deepEqual((await call("read_email_thread", { thread_id: "tt" })).messages.map((message) => message.message_id), ["team-mail"]);
	const labels = await call("list_labels", { mailbox: "team@example.com" });
	assert.equal(labels.mailboxes[0].system_labels.find((label) => label.label_id === "DRAFT").total, 0);
	await rejectsWith(call("read_email", { message_id: "ben-draft" }), /was not found/);
});

test("search operators, OR and negation", async (t) => {
	const { mail, attach, found } = await setup(t);
	mail("invoice", { subject: "March invoice", cc_addr: "Carla <carla@acme.test>", created_at: now - 2 * day });
	mail("report", { from_addr: "bob@other.test", subject: "Quarterly report", read: 1, starred: 1, created_at: now - 40 * day });
	mail("bill", { from_addr: "bob@other.test", subject: "Bill", folder_id: "f-bills", created_at: now - 500 * day });
	mail("order", { mailbox_id: "mb-shop", folder_id: "f-shop", subject: "Order" });
	mail("sent", { direction: "outbound", status: "sent", from_addr: "ana@example.com", to_addr: "zoe@acme.test", read: 1 });
	mail("later", { direction: "outbound", status: "queued", from_addr: "ana@example.com", to_addr: "dan@other.test", read: 1 });
	mail("kept", { status: "archived", from_addr: "eve@other.test" });
	await attach("a1", "invoice", "March_100%.pdf", "application/pdf", new Uint8Array(3));
	const cases = {
		"from:zoe": ["invoice", "order"],
		"to:zoe": ["sent"],
		"cc:carla": ["invoice"],
		"subject:invoice": ["invoice"],
		'subject:"quarterly report"': ["report"],
		'subject:"report quarterly"': [],
		"has:attachment": ["invoice"],
		"filename:pdf": ["invoice"],
		"filename:100%": ["invoice"],
		"filename:1_0": [],
		"is:starred is:read": ["report"],
		"is:unread from:bob": ["bill"],
		"newer_than:7d": ["invoice", "kept", "later", "order", "sent"],
		"older_than:1y": ["bill"],
		"older_than:1m newer_than:1y": ["report"],
		"in:inbox": ["invoice", "report"],
		"in:sent": ["sent"],
		"in:scheduled": ["later"],
		"in:archive": ["kept"],
		'label:"paid bills"': ["bill"],
		"label:paid-bills": ["bill"],
		"label:orders": ["order"],
		"from:zoe -label:orders": ["invoice"],
		// Mail without a label has no folder id; excluding a label must keep it.
		"-label:orders in:inbox": ["invoice", "report"],
		"-from:zoe -in:sent": ["bill", "kept", "later", "report"],
		"-cc:carla from:zoe": ["order"],
		"-has:attachment from:zoe": ["order"],
		"from:eve OR subject:bill": ["bill", "kept"],
		"from:zoe OR from:bob is:starred": ["report"],
		"invoice -zoe": [],
		'"body of kept"': ["kept"],
	};
	for (const [query, expected] of Object.entries(cases)) assert.deepEqual(await found(query), expected, query);
	assert.deepEqual(await found(undefined, { label_ids: ["STARRED", "INBOX"] }), ["report"]);
	assert.deepEqual(await found("from:bob", { label_ids: ["f-bills"] }), ["bill"]);
	await rejectsWith(found("label:nope"), /Label "nope" does not exist.*Paid bills/);
	await rejectsWith(found("-label:nope"), /does not exist/);
	await rejectsWith(found(undefined, { label_ids: ["f-shop"], mailbox: "ana@example.com" }), /does not exist/);
	await rejectsWith(found("after:2026-02-31"), /not a calendar date/);
});

test("a failed send is shown as failed, not as sent", async (t) => {
	const { mail, call, found } = await setup(t);
	mail("failed", { direction: "outbound", status: "failed", read: 1 });
	mail("sent", { direction: "outbound", status: "sent", read: 1 });
	const { emails } = await call("search_emails");
	assert.deepEqual(emails.map((email) => [email.message_id, email.status, email.label_ids]), [["sent", "sent", ["SENT"]], ["failed", "failed", []]]);
	assert.equal((await call("read_email", { message_id: "failed" })).status, "failed");
	assert.deepEqual(await found("in:sent"), ["sent"]);
});

test("a complete address matches only that address", async (t) => {
	const { mail, found, call } = await setup(t);
	const spoof = '"ann@ext.test" <evil@bad.test>';
	mail("ann", { from_addr: '"Ann, B" <Ann@Ext.test>', created_at: now - 900 });
	mail("bare", { from_addr: "ann@ext.test", created_at: now - 900 });
	mail("mary", { from_addr: "mary.ann@ext.test" });
	mail("longer", { from_addr: "ann@ext.test.evil.test" });
	mail("spoof", { from_addr: spoof });
	mail("spoof2", { from_addr: '"<ann@ext.test>" <evil@bad.test>' });
	assert.deepEqual(await found("from:ann@ext.test"), ["ann", "bare"]);
	assert.deepEqual(await found('from:"Ann <ANN@ext.test>"'), ["ann", "bare"]);
	assert.equal((await call("search_emails", { query: "from:ann@ext.test", max_results: 1 })).emails[0].message_id, "bare");
	assert.deepEqual(await found("-from:ann@ext.test"), ["longer", "mary", "spoof", "spoof2"]);
	assert.deepEqual(await found("from:ann@ext.test OR from:mary.ann@ext.test"), ["ann", "bare", "mary"]);
	assert.equal((await found("from:ann")).length, 6);
	assert.equal((await found("from:ext.test")).length, 6);

	const lists = {
		named: ['"Bob" <bob@ext.test>, "Ann" <ann@ext.test>, "Carl" <carl@ext.test>', true],
		first: ["ann@ext.test, bob@ext.test", true],
		last: ["bob@ext.test,ANN@ext.test", true],
		typed: ["Bob <bob@ext.test>; Ann <ann@ext.test>", true],
		escaped: ['"Bob \\"B\\" \\\\" <bob@ext.test>, ann@ext.test', true],
		afterSpoof: ['"x <ann@ext.test>, y" <evil@bad.test>, "Ann" <ann@ext.test>', true],
		mary: ["mary.ann@ext.test, ann@ext.test.evil.test", false],
		name: ['"ann@ext.test" <evil@bad.test>', false],
		nameEntry: ['"x, ann@ext.test, y" <evil@bad.test>', false],
		nameAngle: ['"x <ann@ext.test>, y" <evil@bad.test>', false],
		nameQuoted: ['"x\\" <ann@ext.test>, y" <evil@bad.test>', false],
		nameStart: ['"<ann@ext.test>, y" <evil@bad.test>', false],
	};
	for (const [id, [value]] of Object.entries(lists)) {
		mail(`to-${id}`, { to_addr: value, from_addr: "z@z.test" });
		mail(`cc-${id}`, { to_addr: "z@z.test", cc_addr: value, from_addr: "z@z.test" });
	}
	const expected = (prefix, wanted) => Object.entries(lists).filter(([, [, listed]]) => listed === wanted).map(([id]) => `${prefix}-${id}`);
	assert.deepEqual(await found("cc:ann@ext.test"), expected("cc", true).sort());
	assert.deepEqual(await found("to:ann@ext.test"), [...expected("to", true), ...expected("cc", true)].sort());
	assert.deepEqual(await found("from:z@z.test -to:ann@ext.test"), [...expected("to", false), ...expected("cc", false)].sort());
	assert.deepEqual(await found("from:z@z.test -cc:ann@ext.test"), [...expected("to", true), ...expected("to", false), ...expected("cc", false)].sort());
});

test("statements stay within D1's 100 bound parameters", async (t) => {
	const { env, sqlite, mail, found, call } = await setup(t, { mailboxIds: [...Array.from({ length: 120 }, (_, index) => `many-${index}`), "mb-ana"] });
	for (let index = 0; index < 120; index += 1) {
		sqlite.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES (?, 'ana', 'd1', ?, 'personal', 0, 1)").run(`many-${index}`, `many${index}`);
		sqlite.prepare("INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES (?, 'ana', ?, 'Same', '#000000', 1)").run(`same-${index}`, `many-${index}`);
	}
	mail("far", { mailbox_id: "many-119", folder_id: "same-119", thread_id: "tt" });
	const counts = [];
	const prepare = env.DB.prepare.bind(env.DB);
	env.DB.prepare = (text) => {
		const statement = prepare(text);
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => { counts.push(values.length); return bind(...values); };
		return statement;
	};
	assert.deepEqual(await found("from:zoe label:same"), ["far"]);
	assert.deepEqual(await found("-label:same"), []);
	for (const [name, args] of [["get_recent_emails"], ["search_emails", { query: "to:ana@example.com" }], ["search_thread_ids"], ["list_labels"], ["list_drafts"], ["list_history"], ["read_email_thread", { thread_id: "tt" }], ["check_quota"]]) await call(name, args);
	const { cursor } = await call("list_history");
	await rejectsWith(call("list_history", { cursor }), /at most 90 mailboxes/);
	await rejectsWith(found(`cc:"${"word ".repeat(120)}"`), /too many conditions/);
	await rejectsWith(found(Array.from({ length: 25 }, (_, index) => `to:a${index}@b.test`).join(" OR ")), /too many conditions/);
	// A long but allowed query still pages, whether the connection has few mailboxes or many.
	const wide = `in:spam OR ${Array.from({ length: 24 }, (_, index) => `from:u${index}`).join(" OR ")} OR from:zoe`.replace(" OR from:u23", "");
	for (const mailboxIds of [5, 20].map((size) => Array.from({ length: size }, (_, index) => `many-${119 - index}`))) {
		const search = readTools.find((tool) => tool.name === "search_email_ids");
		const context = () => ({ env, baseUrl: "https://mail.example.com", principal: { keyId: "key", user: user("ana"), scopes: [], mailboxIds } });
		mail(`second-${mailboxIds.length}`, { mailbox_id: "many-119" });
		const first = await search.run(context(), { query: wide, max_results: 1 });
		assert.equal((await search.run(context(), { query: wide, max_results: 1, page_token: first.next_page_token })).message_ids.length, 1);
	}
	assert.ok(counts.length > 10 && Math.max(...counts) <= 100, `a statement binds ${Math.max(...counts)} parameters`);
	// D1 also refuses LIKE patterns over 50 bytes, so long values must not become one.
	const long = `${"very.long.name".repeat(4)}@example.com`;
	mail("long", { cc_addr: long, subject: `x ${"long subject ".repeat(8)}` });
	assert.deepEqual(await found(`cc:${long} subject:"${"long subject ".repeat(7).trim()}"`), ["long"]);
});

test("dates are read in the user's day and as epoch seconds", async (t) => {
	const { mail, found } = await setup(t, { timeZone: "Asia/Tokyo" });
	const midnight = Date.UTC(2026, 2, 9, 15) / 1000;
	mail("before", { created_at: midnight - 1 });
	mail("on", { created_at: midnight });
	assert.deepEqual(await found("after:2026/03/10"), ["on"]);
	assert.deepEqual(await found("before:2026-03-10"), ["before"]);
	assert.deepEqual(await found(`after:${midnight}`), ["on"]);
	assert.equal(periodStart(new Date("2026-03-31T10:00:00Z"), 1, "m").toISOString(), "2026-02-28T10:00:00.000Z");
	assert.equal(periodStart(new Date("2024-02-29T10:00:00Z"), 1, "y").toISOString(), "2023-02-28T10:00:00.000Z");
});

test("a filter that cannot be applied stops the search instead of widening it", async (t) => {
	const { mail, found } = await setup(t);
	mail("any");
	for (const query of ["category:promotions", "larger:5M", "is:important", "has:drive", "form:zoe", "from:", "from:me", 'subject:"***"', "from:zoe ***", "newer_than:week", "after:yesterday", "from:(a OR b)", "{from:a from:b}", "OR from:zoe", "from:zoe OR", 'subject:"open', "-in:anywhere"]) {
		assert.ok(parseMailQuery(query).warnings.length, query);
		await rejectsWith(found(query), /This search was not run/);
	}
	await rejectsWith(found(Array.from({ length: 26 }, (_, index) => `w${index}`).join(" ")), /at most 25/);
	// Text that only looks like an operator can be quoted; addresses and times are plain text.
	assert.deepEqual(parseMailQuery('"category:promotions" 10:30 https://a.test/x').warnings, []);
	assert.deepEqual(await found('"see from:nobody"'), []);
});

test("Spam and Trash are left out unless a place is asked for", async (t) => {
	const { mail, found, call } = await setup(t);
	mail("inbox");
	mail("spam", { status: "spam" });
	mail("trash", { status: "trash" });
	mail("bob-spam", { status: "spam", from_addr: "bob@acme.test" });
	mail("bob", { from_addr: "bob@acme.test" });
	assert.deepEqual(await found("from:zoe"), ["inbox"]);
	assert.deepEqual(await found(undefined), ["bob", "inbox"]);
	assert.deepEqual(await found("-in:sent from:zoe"), ["inbox"]);
	assert.deepEqual(await found("in:spam from:zoe"), ["spam"]);
	assert.deepEqual(await found("in:anywhere from:zoe"), ["inbox", "spam", "trash"]);
	assert.deepEqual(await found("in:anywhere -in:spam from:zoe"), ["inbox", "trash"]);
	assert.deepEqual(await found("in:trash OR from:bob"), ["bob", "trash"]);
	assert.deepEqual(await found(undefined, { label_ids: ["TRASH"] }), ["trash"]);
	assert.deepEqual((await call("get_recent_emails")).emails.map((email) => email.message_id).sort(), ["bob", "inbox"]);
});

test("pages neither skip nor repeat messages of the same second", async (t) => {
	const { mail, call } = await setup(t);
	const ids = Array.from({ length: 7 }, (_, index) => `m${index}`);
	for (const id of ids) mail(id, { created_at: now, thread_id: `t-${id}` });
	for (const [name, read] of [
		["search_emails", (page) => page.emails.map((email) => email.message_id)],
		["get_recent_emails", (page) => page.emails.map((email) => email.message_id)],
		["search_email_ids", (page) => page.message_ids],
		["search_thread_ids", (page) => page.threads.map((thread) => thread.thread_id.slice(2))],
	]) {
		const seen = [];
		let token;
		for (let guard = 0; guard < 5; guard += 1) {
			const page = await call(name, { max_results: 3, ...(token ? { page_token: token } : {}) });
			seen.push(...read(page));
			token = page.next_page_token;
			if (!token) break;
		}
		assert.deepEqual(seen, [...ids].reverse(), name);
	}
	const { next_page_token: token, total } = await call("search_email_ids", { query: "from:zoe", max_results: 2 });
	assert.equal(total, 7);
	await rejectsWith(call("search_email_ids", { query: "from:bob", max_results: 2, page_token: token }), /other arguments/);
	for (const bad of ["zzz", "%%%", Buffer.from('["x",1]').toString("base64url"), Buffer.from('["x","1","m"]').toString("base64url")]) {
		await rejectsWith(call("search_email_ids", { query: "from:zoe", page_token: bad }), /page_token is not valid/);
	}
});

test("threads are read once, per mailbox, without quoted text", async (t) => {
	const { mail, call } = await setup(t);
	mail("t1", { thread_id: "root", created_at: now - 300 });
	mail("t2", { thread_id: "root", created_at: now - 200, direction: "outbound", status: "sent", text_body: "Sounds good.\n\nOn Mon, Zoe wrote:\n> Body of t1" });
	mail("t3", { thread_id: "root", created_at: now - 100, status: "trash" });
	mail("copy", { thread_id: "root", mailbox_id: "mb-shop" });
	mail("alone");
	const byMessage = await call("read_email_thread", { message_id: "t2" });
	assert.deepEqual(byMessage.messages.map((message) => message.message_id), ["t1", "t2"]);
	assert.equal(byMessage.messages[1].body, "Sounds good.");
	assert.equal(byMessage.messages[1].quoted_text_removed, true);
	assert.match((await call("read_email", { message_id: "t2" })).body, /> Body of t1/);
	// A message in Trash can still be read in its conversation when it is the one asked for.
	assert.deepEqual((await call("read_email_thread", { message_id: "t3" })).messages.map((message) => message.message_id), ["t1", "t2", "t3"]);
	await rejectsWith(call("read_email_thread", { thread_id: "root" }), /several mailboxes: .*Pass one as mailbox/);
	assert.deepEqual((await call("read_email_thread", { thread_id: "root", mailbox: "shop@quiet.test" })).messages.map((message) => message.message_id), ["copy"]);
	// A message without a thread is shown with its own id as thread_id, which must be accepted back.
	const [{ thread_id: ownId }] = (await call("search_emails", { query: '"body of alone"' })).emails;
	assert.deepEqual((await call("read_email_thread", { thread_id: ownId })).messages.map((message) => message.message_id), ["alone"]);
	const batch = await call("batch_read_email_threads", { message_ids: ["t1", "t2", "alone", "nope"], thread_ids: ["ignored"] });
	assert.deepEqual(batch.threads.map((thread) => [thread.thread_id, thread.mailbox]), [["root", "ana@example.com"], ["alone", "ana@example.com"]]);
	assert.deepEqual(batch.not_found, ["nope"]);
	assert.equal((await call("batch_read_thread", { thread_ids: ["root", "root", "alone"] })).threads.length, 3);
	assert.deepEqual((await call("search_thread_ids", { mailbox: "ana@example.com" })).threads.map((thread) => [thread.thread_id, thread.matching_messages]).sort(), [["alone", 1], ["root", 2]]);
});

test("a long thread pages back to older messages", async (t) => {
	const { mail, call } = await setup(t);
	for (let index = 0; index < 30; index += 1) mail(`n${String(index).padStart(2, "0")}`, { thread_id: "long", created_at: now - 100 + index });
	const latest = await call("read_email_thread", { thread_id: "long" });
	assert.deepEqual([latest.messages.length, latest.messages[0].message_id, latest.messages.at(-1).message_id], [25, "n05", "n29"]);
	const older = await call("read_email_thread", { thread_id: "long", page_token: latest.next_page_token });
	assert.deepEqual([older.messages.length, older.messages[0].message_id, older.next_page_token], [5, "n00", undefined]);
	const [batched] = (await call("batch_read_thread", { thread_ids: ["long"] })).threads;
	assert.equal(batched.older_messages_omitted, true);
	assert.equal(batched.messages.at(-1).message_id, "n29");
});

test("a thread wholly in Trash or Spam keeps all its pages", async (t) => {
	const { mail, call } = await setup(t);
	for (let index = 0; index < 30; index += 1) mail(`x${String(index).padStart(2, "0")}`, { thread_id: "binned", status: index % 2 ? "trash" : "spam", created_at: now - 100 + index });
	for (const args of [{ thread_id: "binned" }, { message_id: "x03" }]) {
		const latest = await call("read_email_thread", args);
		assert.equal(latest.messages.length, 25);
		const older = await call("read_email_thread", { ...args, page_token: latest.next_page_token });
		assert.deepEqual(older.messages.map((message) => message.message_id), ["x00", "x01", "x02", "x03", "x04"]);
	}
});

test("HTML too long to convert whole is reported as cut", async (t) => {
	const { mail, call } = await setup(t);
	mail("huge", { text_body: null, html_body: `<p>Start</p><!--${"x".repeat(250_000)}--><p>The end</p>` });
	for (const email of [await call("read_email", { message_id: "huge" }), (await call("batch_read_email", { message_ids: ["huge"] })).emails[0], (await call("read_email_thread", { message_id: "huge" })).messages[0]]) {
		assert.equal(email.truncated, true);
		assert.match(email.body_note, /end is missing/);
	}
	mail("fits", { text_body: null, html_body: "<p>Start</p>" });
	const fits = await call("read_email", { message_id: "fits" });
	assert.deepEqual([fits.truncated, fits.body_note], [false, undefined]);
});

test("long text is cut, can be read on, and a batch stays within its size", async (t) => {
	const { sqlite, mail, call } = await setup(t);
	const text = Array.from({ length: 9000 }, (_, index) => `line${index}`).join("\n");
	mail("long", { text_body: text });
	const parts = [];
	let offset = 0;
	do {
		const page = await call("read_email", { message_id: "long", body_offset: offset });
		assert.ok(page.body.length <= 30_000);
		assert.equal(page.body_length, text.length);
		parts.push(page.body);
		offset = page.next_body_offset;
		assert.equal(page.truncated, offset !== undefined);
	} while (offset !== undefined);
	assert.equal(parts.join(""), text);
	await rejectsWith(call("read_email", { message_id: "long", body_offset: text.length }), /past the end/);
	const ids = Array.from({ length: 24 }, (_, index) => `big${index}`);
	for (const id of ids) mail(id, { text_body: text, cc_addr: "someone@acme.test, ".repeat(500) });
	mail("short", { text_body: 'One "short" line\nand another' });
	const batch = await call("batch_read_email", { message_ids: [...ids, "short"] });
	assert.ok(JSON.stringify(batch).length < 80_000, `batch has ${JSON.stringify(batch).length} characters`);
	assert.equal(batch.emails.at(-1).body, 'One "short" line\nand another');
	assert.equal(batch.emails.at(-1).truncated, false);
	assert.ok(batch.emails[0].truncated && batch.emails[0].next_body_offset > 0);
	assert.throws(() => readTools.find((tool) => tool.name === "batch_read_email").inputSchema.parse({ message_ids: Array(26).fill("x") }));
	mail("html", { text_body: null, html_body: "<style>p{}</style><p>Hello&nbsp;<b>Ana</b></p>\n\n\n\n<p>Bye</p>" });
	assert.equal((await call("read_email", { message_id: "html" })).body, "Hello Ana\n\nBye");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE read = 1").get().n, 0);
});

test("labels carry counts per mailbox", async (t) => {
	const { mail, call } = await setup(t);
	mail("i1");
	mail("i2", { read: 1, starred: 1 });
	mail("b1", { folder_id: "f-bills" });
	mail("s1", { status: "spam" });
	mail("o1", { mailbox_id: "mb-shop" });
	const { mailboxes } = await call("list_labels");
	const ana = mailboxes.find((item) => item.mailbox === "ana@example.com");
	const counts = Object.fromEntries(ana.system_labels.map((label) => [label.label_id, [label.total, label.unread]]));
	assert.deepEqual([counts.INBOX, counts.UNREAD, counts.STARRED, counts.SPAM, counts.SENT], [[2, 1], [2, 2], [1, 0], [1, 1], [0, 0]]);
	assert.deepEqual(ana.custom_labels, [{ label_id: "f-bills", name: "Paid bills", color: "#ff0000", total: 1, unread: 1, url: "https://mail.example.com/folders/f-bills" }]);
	const [bill] = (await call("search_emails", { label_ids: ["f-bills"] })).emails;
	assert.deepEqual([bill.label, bill.label_ids, bill.url], ["Paid bills", ["f-bills", "UNREAD"], "https://mail.example.com/folders/f-bills/b1"]);
});

test("history reports changes since a cursor", async (t) => {
	const { sqlite, mail, call } = await setup(t);
	mail("before");
	mail("gone");
	const { cursor, added } = await call("list_history");
	assert.deepEqual(added, []);
	assert.equal((await call("get_profile")).history_cursor, cursor);
	mail("arrived");
	mail("hidden", { user_id: "ben", mailbox_id: "mb-team", status: "draft", direction: "outbound" });
	mail("bens", { user_id: "ben", mailbox_id: "mb-ben" });
	sqlite.exec("UPDATE messages SET read = 1 WHERE id = 'before'; DELETE FROM messages WHERE id = 'gone'");
	const changes = await call("list_history", { cursor });
	assert.deepEqual([changes.added.map((row) => row.message_id), changes.changed.map((row) => row.message_id), changes.removed_message_ids, changes.has_more], [["arrived"], ["before"], ["gone"], false]);
	assert.deepEqual((await call("list_history", { cursor: changes.cursor })).added, []);
	const first = await call("list_history", { cursor, max_results: 1 });
	assert.equal(first.has_more, true);
	await rejectsWith(call("list_history", { cursor: "c1:1:other" }), /can no longer be used/);
	await rejectsWith(call("list_history", { cursor, mailbox: "ana@example.com" }), /another mailbox argument/);
	sqlite.exec("UPDATE jmap_change_floor SET seq = 1000000");
	await rejectsWith(call("list_history", { cursor }), /over 30 days old/);
});

test("attachments are read by name or id, within the limits", async (t) => {
	const { mail, attach, call } = await setup(t);
	mail("files");
	mail("other", { mailbox_id: "mb-ben", user_id: "ben" });
	await attach("txt", "files", "notes.txt", "text/plain", new TextEncoder().encode(`Hi ${"x".repeat(40_000)}`));
	await attach("png", "files", "photo.png", "image/jpeg", PNG);
	await attach("pdf", "files", "doc.pdf", "application/pdf", new Uint8Array(9));
	await attach("exe", "files", "setup.exe", "text/plain", new Uint8Array(9));
	await attach("dup1", "files", "same.txt", "text/plain", new Uint8Array(1));
	await attach("dup2", "files", "same.txt", "text/plain", new Uint8Array(2));
	await attach("secret", "other", "notes.txt", "text/plain", new Uint8Array(1));
	const text = await call("read_attachment", { message_id: "files", filename: "notes.txt" });
	assert.deepEqual([text.attachment_id, text.text.length, text.truncated, text.next_text_offset], ["txt", 30_000, true, 30_000]);
	assert.equal((await call("read_attachment", { message_id: "files", attachment_id: "txt", text_offset: 30_000 })).truncated, false);
	const image = await call("read_attachment", { message_id: "files", filename: "photo.png" });
	assert.ok(image instanceof MailToolContentResult);
	// The declared type is wrong; the bytes decide.
	assert.deepEqual(image.blocks, [{ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") }]);
	const pdf = await call("read_attachment", { message_id: "files", filename: "doc.pdf" });
	assert.equal(pdf.text, undefined);
	assert.equal(pdf.url, "https://mail.example.com/inbox/files");
	const blocked = await call("read_attachment", { message_id: "files", filename: "setup.exe" });
	assert.match(blocked.risk, /^blocked/);
	assert.equal(blocked.text, undefined);
	await rejectsWith(call("read_attachment", { message_id: "files", filename: "same.txt" }), /dup1.*dup2/);
	await rejectsWith(call("read_attachment", { message_id: "files", filename: "Notes.txt" }), /no attachment named.*notes\.txt/);
	await rejectsWith(call("read_attachment", { message_id: "files", attachment_id: "secret" }), /no attachment with id/);
	await rejectsWith(call("read_attachment", { message_id: "other", attachment_id: "secret" }), /was not found/);
	const { attachments } = await call("read_email", { message_id: "files" });
	assert.equal(attachments.length, 6);
	assert.match(attachments.find((file) => file.filename === "setup.exe").risk, /^blocked/);
});

test("the profile photo is returned as an image", async (t) => {
	const { env, sqlite, call } = await setup(t);
	assert.deepEqual(await call("fetch_profile_photo"), { address: "ana@example.com", has_photo: false });
	sqlite.exec("UPDATE users SET avatar_key = 'avatars/ana' WHERE id = 'ana'");
	await env.BUCKET.put("avatars/ana", PNG);
	assert.equal((await call("fetch_profile_photo", { mailbox: "ana@example.com" })).blocks[0].mimeType, "image/png");
	assert.equal((await call("fetch_profile_photo", { mailbox: "shop@quiet.test" })).has_photo, false);
});

test("quota without provider credentials states what is unknown", async (t) => {
	const saved = {};
	for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "AWS_DEFAULT_REGION"]) { saved[name] = process.env[name]; delete process.env[name]; }
	t.after(() => { for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value; });
	const { sqlite, mail, call } = await setup(t);
	mail("s1", { direction: "outbound", status: "sent" });
	mail("s2", { direction: "outbound", status: "sent" });
	mail("team", { direction: "outbound", status: "sent", mailbox_id: "mb-team", user_id: "ben" });
	sqlite.exec(`INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at) VALUES
		('j1', 'ana', 's1', 'sent', '{}', ${now}, ${now}), ('j2', 'ana', 's2', 'sent', '{}', ${now - 3 * day}, ${now - 3 * day}), ('j3', 'ben', 'team', 'sent', '{}', ${now}, ${now})`);
	const report = await call("check_quota");
	const row = (address) => report.mailboxes.find((item) => item.mailbox === address);
	assert.deepEqual(row("ana@example.com").your_messages, { sent_today: 1, failed_today: 0, waiting_now: 0 });
	assert.deepEqual([row("ana@example.com").provider, row("ana@example.com").can_send], ["ses", false]);
	assert.match(row("ana@example.com").note, /no AWS credentials/);
	assert.equal(row("shop@quiet.test").provider, "none");
	assert.equal(row("team@example.com").your_messages.sent_today, 0);
	assert.equal(report.limits_per_message.recipients, 50);
	assert.equal(report.provider_quota, null);
	assert.equal(report.installation, undefined);
	const sending = await call("list_sending_addresses", { mailbox: "ana@example.com" });
	assert.deepEqual(sending.mailboxes[0].addresses.map((item) => [item.address, item.primary, item.can_send]), [["ana@example.com", true, false], ["hello@example.com", false, false]]);
});

test("the primary administrator sees the provider's figures, or null and why", async (t) => {
	const { env, call } = await setup(t, { userId: "ben", mailboxIds: ["mb-ben"] });
	const unknown = await call("check_quota");
	assert.deepEqual([unknown.provider_quota[0].provider, unknown.provider_quota[0].limit, unknown.provider_quota[0].remaining], ["ses", null, null]);
	assert.match(unknown.provider_quota[0].note, /No AWS credentials/);
	assert.equal(unknown.installation.sent_today, 0);
	Object.assign(env, { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret", AWS_REGION: "eu-west-1" });
	let reply = () => Response.json({ ProductionAccessEnabled: true, SendingEnabled: true, SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 30 } });
	t.mock.method(globalThis, "fetch", async () => reply());
	const known = await call("check_quota");
	assert.deepEqual(known.provider_quota, [{ provider: "ses", limit: 200, period: "rolling 24 hours", used: 30, remaining: 170, max_per_second: 1 }]);
	reply = () => Response.json({ message: "no" }, { status: 403 });
	const [refused] = (await call("check_quota")).provider_quota;
	assert.deepEqual([refused.remaining, /HTTP 403/.test(refused.note)], [null, true]);
});

test("the primary administrator sees Cloudflare's daily limit", async (t) => {
	const { env, sqlite, call } = await setup(t, { userId: "ben", mailboxIds: ["mb-ben"] });
	sqlite.exec("UPDATE domains SET sending_provider = 'cloudflare' WHERE id = 'd1'");
	Object.assign(env, { CMAIL_RUNTIME: undefined, CF_TOKEN: "token" });
	const paths = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const path = new URL(url).pathname.replace("/client/v4", "");
		paths.push(path);
		if (path === "/zones/zone-1") return Response.json({ success: true, result: { id: "zone-1", account: { id: "acct" } } });
		if (path === "/accounts/acct/email/sending/limits") return Response.json({ success: true, result: { quota: { unit: "day", value: 1000 }, recipient_mode: "arbitrary", usage: { over_quota: false, resets_at: "2026-12-28T00:00:00Z", sent: 42 } } });
		return Response.json({ success: true, result: [] });
	});
	const report = await call("check_quota");
	assert.deepEqual(report.provider_quota, [{ provider: "cloudflare", limit: 1000, period: "day", used: 42, remaining: 958, resets_at: "2026-12-28T00:00:00Z" }]);
	assert.equal(report.mailboxes[0].can_send, true);
	assert.ok(paths.includes("/accounts/acct/email/sending/limits"));
});

test("every tool is read-only, described and refuses unknown arguments", () => {
	assert.equal(new Set(readTools.map((tool) => tool.name)).size, readTools.length);
	for (const tool of readTools) {
		assert.equal(tool.scope, "mcp:read");
		assert.equal(tool.annotations.readOnlyHint, true);
		assert.ok(tool.description.length > 60, tool.name);
		assert.equal(tool.inputSchema.safeParse({ unknown_argument: 1 }).success, false, tool.name);
	}
});
