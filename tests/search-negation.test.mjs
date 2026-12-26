import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

process.env.CMAIL_DB_DIALECT = "sqlite";
const { app, newDatabase } = await loadApp("search-negation", `
	export { and, eq } from "drizzle-orm";
	export { buildSearchConditions } from "./src/lib/search/conditions.ts";
	export { messages } from "./src/db/schema/index.ts";
`);
const { and, eq, buildSearchConditions, messages } = app;

test("SQLite negative search works alone, in pairs, and with positive terms or filters", async (t) => {
	const { db } = await newDatabase(t, sharedMailboxSeed("read"));
	const base = { userId: "admin", mailboxId: "mb-team", direction: "inbound", fromAddr: "bob@y.test", toAddr: "a@x.test" };
	await db.insert(messages).values([
		{ ...base, id: "m1", subject: "Newsletter weekly" },
		{ ...base, id: "m2", subject: "Invoice due", read: true },
		{ ...base, id: "m3", subject: null, textBody: "Hello there" },
		{ ...base, id: "m4", mailboxId: "mb-admin", subject: "Hello private" },
	]);
	const search = async (query) => {
		const rows = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.mailboxId, "mb-team"), ...buildSearchConditions(query)));
		return rows.map((row) => row.id).sort();
	};
	assert.deepEqual(await search("-newsletter"), ["m2", "m3"]);
	assert.deepEqual(await search('-newsletter -"invoice due"'), ["m3"]);
	assert.deepEqual(await search("-newsletter hello"), ["m3"]);
	assert.deepEqual(await search("subject:invoice -newsletter"), ["m2"]);
	assert.deepEqual(await search("is:unread -newsletter"), ["m3"]);
	assert.deepEqual(await search("is:read"), ["m2"]);
});
