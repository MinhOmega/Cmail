import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("mail-notifications", `
	export { processInboundMessage } from "./src/lib/email/inbound.ts";
	export { getMailboxNotificationTarget } from "./src/lib/realtime/utils.ts";
	export { messageNotificationContent, notificationHeaderRecipient } from "./src/lib/realtime/message-notification.ts";
	export { parseNewMessageEvent } from "./src/hooks/message-realtime-utils.ts";
	export { buildApnsPayload } from "./src/lib/push/native.ts";
`);

test("mail alerts require read access, including for the domain owner", async (t) => {
	const { env, sqlite } = await newDatabase(t, sharedMailboxSeed("read_only"));
	const target = (id) => app.getMailboxNotificationTarget(env, id);
	assert.deepEqual((await target("mb-delegate")).userIds, ["delegate"]);
	assert.deepEqual((await target("mb-team")).userIds.sort(), ["admin", "author", "delegate"]);
	sqlite.exec("DELETE FROM mailbox_access WHERE user_id = 'delegate'");
	assert.deepEqual((await target("mb-team")).userIds.sort(), ["admin", "author"]);
	env.ENABLE_SHARED_MAILBOXES = "false";
	assert.deepEqual((await target("mb-team")).userIds, ["admin"]);
	sqlite.exec("UPDATE mailboxes SET disabled = 1 WHERE id = 'mb-team'");
	assert.equal(await target("mb-team"), null);
	assert.equal(await target("missing"), null);
});

test("an alias delivery uses the actual envelope and routes to the receiving inbox, ignoring a different To header", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
	const { env } = await newDatabase(t, sharedMailboxSeed("read_only") + `
		UPDATE users SET spam_protection_enabled = 0;
		UPDATE mailboxes SET display_name = 'Customer Service' WHERE id = 'mb-team';
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at)
			VALUES ('domain-2', 'admin', 'alias.test', 'zone-2', 'active', 1);
		INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at)
			VALUES ('alias', 'mb-team', 'domain-2', 'support', 1);
	`);
	const delivered = new Map();
	env.REALTIME = {
		getByName(userId) {
			return { async fetch(_url, init) { delivered.set(userId, app.parseNewMessageEvent(init.body)); } };
		},
	};
	env.BUCKET = memoryBucket();
	const payload = { from: "sender@ext.test", to: "support+vip@alias.test", rawR2Key: "inbound/order.eml" };
	await env.BUCKET.put(payload.rawR2Key, "From: Maya <sender@ext.test>\r\nTo: other@ext.test\r\nSubject: Order update\r\n\r\nMessage text\r\n");
	await app.processInboundMessage(env, payload);
	assert.deepEqual([...delivered.keys()].sort(), ["admin", "author", "delegate"]);
	const event = delivered.get("delegate");
	assert.equal(event.mailboxId, "mb-team");
	assert.equal(event.mailboxName, "Customer Service");
	assert.equal(event.mailboxAddress, "team@example.com");
	assert.equal(event.deliveredAddress, payload.to);
	assert.deepEqual(app.messageNotificationContent(event), {
		tag: event.messageId,
		title: "Order update",
		body: "To support+vip@alias.test → team@example.com\nFrom Maya <sender@ext.test>",
		url: `/inbox/${event.messageId}?mailboxId=mb-team`,
	});
	const push = await app.buildApnsPayload({ previews: false, publicKey: null }, "delegate", event);
	assert.doesNotMatch(JSON.stringify(push), /@|Customer Service|Order update/);
});

test("legacy alerts still open and a forged sender name cannot insert a recipient line", () => {
	const event = app.parseNewMessageEvent(JSON.stringify({
		type: "new_message", messageId: "msg", mailboxId: "mb 1", from: "sender@ext.test",
		fromName: "Maya\r\nTo impostor@ext.test\u202e", subject: null,
	}));
	const content = app.messageNotificationContent(event);
	assert.equal(content.title, "New email");
	assert.equal(content.url, "/inbox/msg?mailboxId=mb%201");
	assert.match(content.body, /<sender@ext.test>/);
	assert.doesNotMatch(content.body, /[\r\n\u202e]/);
	assert.equal(app.parseNewMessageEvent('{"type":"new_message"}'), null);
});

test("only an unambiguous visible recipient belonging to this mailbox is shown in unread history", () => {
	const addresses = ["admin@example.org", "hello@example.org"];
	const recipient = (toAddr, ccAddr) => app.notificationHeaderRecipient({ toAddr, ccAddr }, addresses);
	assert.deepEqual(recipient("hello@example.org, other@elsewhere.test"), { address: "hello@example.org", cc: false });
	assert.deepEqual(recipient("other@example.org", "Team <H.ello+demo@example.org>"), { address: "h.ello+demo@example.org", cc: true });
	assert.equal(recipient("other@example.org"), undefined);
	assert.equal(recipient("admin@example.org", "hello@example.org"), undefined);
	assert.equal(recipient("hello@example.org, hello+demo@example.org"), undefined);
});
