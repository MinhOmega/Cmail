import assert from "node:assert/strict";
import test, { after } from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

process.env.CMAIL_DB_DIALECT = "postgres";
const { app } = await loadApp("search-null", `
	export { and } from "drizzle-orm";
	export { openExternalDatabase } from "./src/db/external.ts";
	export { resolveDatabaseConfig } from "./src/db/dialect.ts";
	export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
	export { buildSearchConditions } from "./src/lib/search/conditions.ts";
	export { schema } from "./src/db/index.ts";
`);
const { and, openExternalDatabase, resolveDatabaseConfig, applyPendingMigrations, buildSearchConditions, getDb, schema } = app;

const DB = openExternalDatabase(resolveDatabaseConfig({ DATABASE_URL: "pglite://memory" }), true);
after(() => DB.sqlExecutor.close?.());
await applyPendingMigrations(DB);
const db = getDb({ DB });
await db.insert(schema.users).values({ id: "u1", email: "a@x.test", passwordHash: "x", name: "A" });
await db.insert(schema.domains).values({ id: "d1", userId: "u1", hostname: "x.test", zoneId: "z" });
await db.insert(schema.mailboxes).values({ id: "mb1", userId: "u1", domainId: "d1", localPart: "a" });
const base = { userId: "u1", mailboxId: "mb1", direction: "inbound", fromAddr: "bob@y.test", toAddr: "a@x.test", subject: "Lunch", textBody: "see you", ccAddr: "c@y.test" };
await db.insert(schema.messages).values([
	{ ...base, id: "m_full" },
	{ ...base, id: "m_no_cc", ccAddr: null },
	{ ...base, id: "m_no_subject", subject: null },
	{ ...base, id: "m_no_body", textBody: null, htmlBody: null },
	{ ...base, id: "m_invoice", ccAddr: null, textBody: null, htmlBody: "<p>Your invoice</p>" },
]);

const search = async (query) => {
	const rows = await db.select({ id: schema.messages.id }).from(schema.messages).where(and(...buildSearchConditions(query)));
	return rows.map((row) => row.id).sort();
};

test("a negated term keeps messages whose optional columns are NULL", async () => {
	assert.deepEqual(await search("-invoice"), ["m_full", "m_no_body", "m_no_cc", "m_no_subject"]);
});

test("a positive term still matches through the HTML body", async () => {
	assert.deepEqual(await search("invoice"), ["m_invoice"]);
	assert.deepEqual(await search("lunch -invoice"), ["m_full", "m_no_body", "m_no_cc"]);
});
