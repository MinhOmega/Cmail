import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("mbox-export", `
	export { exportMailboxToMbox } from "./src/lib/export/mbox.ts";
	export { splitMboxBytes, splitMboxMessages } from "./src/lib/import/mbox.ts";
	export { parseImportForm } from "./src/app/api/import/messages/utils.ts";
`);
const { exportMailboxToMbox, splitMboxBytes, splitMboxMessages, parseImportForm } = app;

async function exportBodies(t, bodies) {
	const { env, sqlite } = await newDatabase(t, sharedMailboxSeed("read"));
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES (?, 'admin', 'mb-team', 'inbound', 'maya@example.com', 'me@example.com', ?, ?, 'received', ?)");
	bodies.forEach((body, index) => insert.run(`msg${index}`, `Message ${index}`, body, 1_790_000_000 + index));
	return exportMailboxToMbox(env, "mb-team", "admin");
}

test("a body whose first line starts with From is escaped, so the export reads back as one message", async (t) => {
	const mbox = await exportBodies(t, ["From the whole team: thanks!\nSee you soon.", "Second message"]);
	const messages = splitMboxMessages(mbox);
	assert.equal(messages.length, 2);
	assert.doesNotMatch(mbox, /\r\n\r\nFrom the whole team/);
	assert.match(messages[0], /^Message-ID: /);
	assert.match(messages[0], /\n\nFrom the whole team: thanks!\nSee you soon\.$/);
	assert.match(messages[1], /Subject: Message 1/);
});

test("From at the start of a later body line is still escaped", async (t) => {
	const mbox = await exportBodies(t, ["Hello\nFrom here on, reply inline."]);
	assert.match(mbox, /\n>From here on/);
	assert.equal(splitMboxMessages(mbox).length, 1);
});

test("splitting bytes keeps 8-bit bodies exactly as written", () => {
	const latin1 = Uint8Array.from([...Buffer.from("From a@x Thu\nSubject: s\n\ncaf"), 0xe9, 0x0a, 0x81, 0xff, 0x0a, ...Buffer.from("From b@x Thu\nSubject: t\n\nbody\n")]);
	const parts = splitMboxBytes(latin1.buffer).map((part) => [...new Uint8Array(part)]);
	assert.equal(parts.length, 2);
	assert.deepEqual(parts[0], [...Buffer.from("Subject: s\n\ncaf"), 0xe9, 0x0a, 0x81, 0xff]);
	assert.deepEqual(parts[1], [...Buffer.from("Subject: t\n\nbody")]);
});

test("a body line that already starts with >From survives export and import unchanged", async (t) => {
	const body = "Hi,\n>From the archive: quoted line\n>>From deeper\nBye";
	const [message] = splitMboxMessages(await exportBodies(t, [body]));
	assert.match(message.replace(/\r\n/g, "\n"), /\n\nHi,\n>From the archive: quoted line\n>>From deeper\nBye$/);
});

test("a shared mailbox export omits other users' drafts and templates but retains sent mail", async (t) => {
	const { env, sqlite } = await newDatabase(t, sharedMailboxSeed("read"));
	const insert = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES (?, ?, 'mb-team', 'outbound', 'a@example.com', 'b@example.com', ?, ?, ?, 1)");
	insert.run("m-sent", "admin", "Sent", "shared", "sent");
	insert.run("m-mine", "delegate", "Mine", "own draft", "draft");
	insert.run("m-theirs", "author", "Theirs", "private draft", "draft");
	insert.run("m-template", "admin", "Theirs", "private template", "template");
	const mbox = await exportMailboxToMbox(env, "mb-team", "delegate");
	assert.match(mbox, /Subject: Sent/);
	assert.match(mbox, /Subject: Mine/);
	assert.doesNotMatch(mbox, /Theirs|private draft|private template/);
});

test("multipart mbox imports preserve 8-bit bytes and file flags and report inline and background limits", async () => {
	const content = Buffer.concat([Buffer.from("From a@x Thu\nSubject: s\n\ncaf"), Buffer.from([0xe9]), Buffer.from("\nFrom b@x Thu\nSubject: t\n\nbody".repeat(5001))]);
	for (const [background, limit] of [[false, 100], [true, 5000]]) {
		const form = new FormData();
		form.set("files", new File([content], "mail.mbox", { type: "application/mbox" }));
		form.set("flags", JSON.stringify({ "mail.mbox#1": { read: true, starred: false } }));
		if (background) form.set("background", "1");
		const { messages, truncated } = await parseImportForm(new Request("https://example.test/api/import/messages", { method: "POST", body: form }));
		assert.equal(messages.length, limit);
		assert.equal(truncated, 5002 - limit);
		assert.equal(messages[0].read, true);
		assert.equal(messages[0].starred, false);
		assert.equal(new Uint8Array(messages[0].raw).at(-1), 0xe9);
	}
});
