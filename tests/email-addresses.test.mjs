import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "cmail-mail-addresses-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export * as address from "./src/lib/email/address.ts";
			export { matchesRule } from "./src/lib/email/routing.ts";
			export { resolveThreadId } from "./src/lib/email/threading.ts";
			export { getDb } from "./src/db/index.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "mail-addresses-entry.ts",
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
const { address, matchesRule, resolveThreadId, getDb, SqliteDatabase, applyMigrations } =
	await import(pathToFileURL(join(directory, "entry.mjs")).href);

const { parseEmailAddressParts, getEmailAddressList, normalizeEmailAddress, addressListIncludes } = address;

test("a display name with quotes survives formatEmailAddress and parseEmailAddressParts", () => {
	const formatted = address.formatEmailAddress("maya@example.com", 'Maya "MJ" Chen');
	assert.equal(formatted, '"Maya \\"MJ\\" Chen" <maya@example.com>');
	assert.deepEqual(address.parseEmailAddressParts(formatted), { name: 'Maya "MJ" Chen', address: "maya@example.com" });
	assert.equal(address.getEmailAddress(formatted), "maya@example.com");
	assert.equal(address.normalizeEmailAddress(formatted), "maya@example.com");
	assert.equal(address.getEmailDisplayName(formatted), 'Maya "MJ" Chen');
});

test("a backslash in a display name is unescaped once", () => {
	const formatted = address.formatEmailAddress("ops@example.com", "Ops\\EU");
	assert.equal(formatted, '"Ops\\\\EU" <ops@example.com>');
	assert.deepEqual(address.parseEmailAddressParts(formatted), { name: "Ops\\EU", address: "ops@example.com" });
});

test("an escaped quote does not end the quoted name when splitting a list", () => {
	assert.deepEqual(address.splitEmailAddressList('"5\\" Screens, Inc" <sales@example.com>, bob@example.com'), [
		'"5\\" Screens, Inc" <sales@example.com>',
		"bob@example.com",
	]);
	assert.deepEqual(
		address.getEmailAddressList('"Maya \\"MJ\\" Chen" <Maya@Example.com>, "5\\" Screens, Inc" <sales@example.com>'),
		["maya@example.com", "sales@example.com"],
	);
});

test("plain and unquoted names still parse as before", () => {
	assert.deepEqual(address.parseEmailAddressParts('"Chen, Maya" <maya@example.com>'), { name: "Chen, Maya", address: "maya@example.com" });
	assert.deepEqual(address.parseEmailAddressParts("Ada <ada@example.com>"), { name: "Ada", address: "ada@example.com" });
	assert.deepEqual(address.parseEmailAddressParts("ada@example.com"), { name: null, address: "ada@example.com" });
	assert.deepEqual(address.splitEmailAddressList('"Chen, Maya" <maya@example.com>; bob@example.com'), [
		'"Chen, Maya" <maya@example.com>',
		"bob@example.com",
	]);
});

test("an empty quoted display name leaves just the address", () => {
	assert.deepEqual(address.parseEmailAddressParts('"" <ada@example.com>'), { name: null, address: "ada@example.com" });
});

test("a name ending in a backslash does not swallow the next recipient in a list", () => {
	// JMAP Email/set builds its recipient lists with formatEmailAddress.
	const list = address.joinEmailAddressList([
		address.formatEmailAddress("a@example.com", "Smith\\"),
		address.formatEmailAddress("b@example.com", "Bob"),
	]);
	assert.deepEqual(address.getEmailAddressList(list), ["a@example.com", "b@example.com"]);
	assert.equal(address.getEmailDisplayName(address.splitEmailAddressList(list)[0]), "Smith\\");
});

test("an address in angle brackets without a display name loses the brackets", () => {
	assert.deepEqual(parseEmailAddressParts("<bob@example.com>"), { name: null, address: "bob@example.com" });
	assert.deepEqual(parseEmailAddressParts("  < bob@example.com >  "), { name: null, address: "bob@example.com" });
	assert.deepEqual(parseEmailAddressParts("Bob <bob@example.com>"), { name: "Bob", address: "bob@example.com" });
	assert.deepEqual(parseEmailAddressParts('"" <bob@example.com>'), { name: null, address: "bob@example.com" });
	assert.deepEqual(parseEmailAddressParts("bob@example.com"), { name: null, address: "bob@example.com" });
});

test("recipient dedup treats <bob@example.com> and bob@example.com as one address", () => {
	assert.equal(normalizeEmailAddress("<Bob@Example.com>"), "bob@example.com");
	assert.deepEqual(getEmailAddressList("<bob@example.com>, bob@example.com"), ["bob@example.com"]);
});

test("a sender rule matches a From header written as <address>", () => {
	const rule = { pattern: "bob@example.com", matchField: "sender", matchOperator: "exact", matchValue: "bob@example.com" };
	assert.equal(matchesRule(rule, { toAddress: "me@one.test", fromAddress: "<bob@example.com>" }), true);
});

test("a participant must match a whole address, not a substring", () => {
	assert.equal(addressListIncludes("user@example.com", "user@example.co"), false);
	assert.equal(addressListIncludes("bob@gmail.com", "ob@gmail.com"), false);
	assert.equal(addressListIncludes("Bob <bob@gmail.com>", "b@gmail.com"), false);
	assert.equal(addressListIncludes("bob@gmail.com", "b_b@gmail.com"), false);
	assert.equal(addressListIncludes("\"ob@gmail.com\" <bob@gmail.com>", "ob@gmail.com"), false);
});

test("exact addresses match in any header shape and case", () => {
	assert.equal(addressListIncludes("Bob <Bob@Gmail.com>, ann@x.com", "bob@gmail.com"), true);
	assert.equal(addressListIncludes("a@x.com, \"Doe, Jane\" <jane@x.com>", " JANE@x.com "), true);
	assert.equal(addressListIncludes(null, "a@x.com"), false);
	assert.equal(addressListIncludes("a@x.com", ""), false);
});

test("inbound replies join only a participant's thread, including addresses with SQL wildcard characters", async (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('u', 'me@one.test', 'h', 'Me', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'u', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('box', 'u', 'one', 'me', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, subject, status, read, created_at, thread_id, provider_message_id)
			VALUES ('msg', 'u', 'box', 'inbound', '"other@ext.test" <Bob@ext.test>', 'me@one.test', 'name_%@ext.test', 's', 'received', 1, 1, 'thread', 'parent@ext.test');
	`);
	const db = getDb({ DB: database });
	const reply = { mailboxId: "box", messageId: "reply@ext.test", inReplyTo: "<parent@ext.test>" };
	for (const senderAddress of ["bob@ext.test", "NAME_%@ext.test", "me@one.test"]) {
		assert.equal(await resolveThreadId(db, { ...reply, senderAddress }), "thread");
	}
	for (const senderAddress of ["ob@ext.test", "other@ext.test", "b_b@ext.test", ""]) {
		assert.notEqual(await resolveThreadId(db, { ...reply, senderAddress }), "thread");
	}
	assert.notEqual(await resolveThreadId(db, { mailboxId: "box", messageId: "thread", senderAddress: "" }), "thread");
	assert.equal(await resolveThreadId(db, reply), "thread"); // imports have no sender check
});
