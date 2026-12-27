import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app: { createCmailMcpHandler }, newDatabase } = await loadApp("mcp-server-tools", `export { createCmailMcpHandler } from "./src/lib/mcp/server.ts";`);

const ALL = ["mcp:read", "mcp:draft", "mcp:organize", "mcp:send", "mcp:request-send", "mcp:calendar-read", "mcp:calendar-write"];
const principal = (scopes, source = "oauth") => ({ source, keyId: "key_1", user: { id: "usr_1", email: "a@example.com", role: "user" }, scopes, mailboxIds: ["mbx_1"] });

async function rpc(who, method, params = {}, env = {}) {
	const handler = createCmailMcpHandler(env, who, "https://mail.example.com", "Bearer x");
	try {
		const response = await handler.fetch(new Request("https://mail.example.com/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}));
		assert.equal(response.status, 200);
		const text = await response.text();
		// Streamable HTTP may answer with JSON or with one server-sent event.
		return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: {")).slice(6));
	} finally {
		await handler.close();
	}
}
const list = async (...args) => (await rpc(principal(...args), "tools/list")).result.tools;

test("an app with every permission is offered the whole mail tool set once", async () => {
	const tools = await list(ALL);
	const names = tools.map((tool) => tool.name);
	assert.equal(new Set(names).size, names.length);
	for (const name of [
		"send_email", "send_draft", "forward_emails", "create_draft", "update_draft", "apply_labels_to_emails", "archive_emails", "batch_modify_email",
		"bulk_label_matching_emails", "create_label", "set_label_color", "delete_emails",
		"list_mailboxes", "search_emails", "search_email_ids", "search_thread_ids", "read_email", "batch_read_email", "read_email_thread",
		"batch_read_email_threads", "batch_read_thread", "get_recent_emails", "list_drafts", "list_labels", "list_history", "list_sending_addresses",
		"read_attachment", "get_profile", "fetch_profile_photo", "check_quota",
	]) assert.ok(names.includes(name), name);
	assert.ok(!names.includes("get_email"), "the mailboxId tool set is for static keys");
	assert.ok(!names.some((name) => name.startsWith("manage_")));
	if (process.env.MCP_TOOL_SIZES) for (const tool of tools) console.log(String(JSON.stringify(tool).length).padStart(6), tool.name);
	if (process.env.MCP_TOOL_SIZES) console.log("total", tools.length, JSON.stringify(tools).length);
});

test("every tool states whether it reads, writes or reaches outside", async () => {
	for (const tool of await list(ALL)) {
		assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", tool.name);
		assert.equal(typeof tool.annotations.destructiveHint, "boolean", tool.name);
		assert.equal(typeof tool.annotations.openWorldHint, "boolean", tool.name);
		assert.ok(tool.name.length <= 64);
	}
	const send = (await list(ALL)).find((tool) => tool.name === "send_email");
	assert.deepEqual([send.annotations.readOnlyHint, send.annotations.destructiveHint, send.annotations.openWorldHint], [false, true, true]);
});

test("tools outside the granted permissions are neither listed nor callable", async () => {
	const names = (await list(["mcp:read"])).map((tool) => tool.name);
	assert.ok(names.includes("read_email"));
	for (const name of ["send_email", "send_draft", "forward_emails", "create_draft", "delete_emails", "request_send", "create_event"]) assert.ok(!names.includes(name), name);
	const answer = await rpc(principal(["mcp:read"]), "tools/call", { name: "send_email", arguments: { to: "x@example.com", subject: "s", body: "b" } });
	assert.ok(answer.error || answer.result.isError);
});

test("a static key keeps the earlier tool names", async () => {
	const names = (await list(ALL, "key")).map((tool) => tool.name);
	assert.equal(new Set(names).size, names.length);
	for (const name of ["list_emails", "get_email", "get_thread", "draft_email", "draft_reply", "mark_email_read", "move_email", "move_emails", "discard_draft", "request_send", "send_email"]) assert.ok(names.includes(name), name);
});

test("arguments of the earlier tool set are refused rather than ignored", async () => {
	const answer = await rpc(principal(ALL, "key"), "tools/call", { name: "search_emails", arguments: { mailboxId: "mbx_1", query: "x" } });
	assert.ok(answer.error || answer.result.isError);
	assert.match(JSON.stringify(answer), /mailboxId/);
});

test("a scheduled mail can be cancelled only with permission to send from its mailbox", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('usr_1', 'a@example.com', 'h', 'A', 'user', 1), ('owner', 'o@example.com', 'h', 'O', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d', 'owner', 'example.com', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mbx_1', 'owner', 'd', 'team', 'shared', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('ac', 'mbx_1', 'usr_1', 'read_only', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES ('m', 'owner', 'mbx_1', 'outbound', 'team@example.com', 'x@ext.test', 'queued', 1);
		INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES ('j', 'owner', 'm', 'queued', '{}', 4102444800, 1, 1);
	`);
	const cancel = () => rpc(principal(ALL), "tools/call", { name: "cancel_scheduled_send", arguments: { mailboxId: "mbx_1", messageId: "m" } }, env);
	const status = () => sqlite.prepare("SELECT status FROM messages WHERE id = 'm'").get().status;
	const refused = await cancel();
	assert.equal(refused.result.isError, true);
	assert.match(refused.result.content[0].text, /cannot cancel/);
	assert.equal(status(), "queued");
	sqlite.exec("UPDATE mailbox_access SET permission = 'send_on_behalf'");
	const done = await cancel();
	assert.ok(!done.result.isError, JSON.stringify(done));
	assert.equal(status(), "draft");
});
