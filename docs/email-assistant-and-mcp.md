# Email assistant and MCP

Configure the AI provider in **Admin → Agent**. Cmail supports Cloudflare Workers AI and OpenAI-compatible providers. You can configure multiple models, then choose a model for each mailbox in the assistant's **Settings** view. Assistant chat is available by default once a provider is configured; an admin can turn it off in **Admin → Agent**. The assistant works within the selected mailbox. Mailbox managers can set writing instructions, a draft reviewer, and a daily auto-draft limit. Automatic reply drafts are off until enabled for that mailbox, and a person must review a draft before sending it. **Admin → Agent → View Usage** shows AI request totals, estimated spend, daily usage, and a paginated activity log.

The `list_emails` tool uses cursor pagination: omit `cursor` or set it to `null` for the first page, then pass the exact `nextCursor` returned by the previous page for the same mailbox and folder. A `null` `nextCursor` means there are no more pages. Cursors are message IDs, not page numbers or offsets; an invalid or inaccessible cursor returns retry guidance rather than restarting pagination silently.

You can follow up on an assistant draft in chat. The assistant can revise its body, subject, sender, recipients, and send time, copy an attachment from an email in the selected mailbox, or remove a draft attachment. It reads the latest draft revision before editing. A requested send time does not queue delivery on its own: the assistant creates a review link, and the user confirms the exact draft and time in Cmail. The composer can also edit an assistant draft, add local files, and request the same review. Apply the latest database migration before using scheduled assistant drafts.

While the assistant is responding, you can enter more messages. They appear in a queue above the prompt and run in order after the current response. You can edit or remove a queued message, or choose **Steer** to stop the current response and send that queued message next. Switching chats or closing the assistant clears the local queue.

## Connect an AI client

The MCP server is `https://<your-cmail-origin>/mcp` (Streamable HTTP). Clients that support OAuth need only that URL: they open Cmail in the browser, you sign in, choose the mailboxes and permissions, and allow the connection. Apply the latest database migration first.

| Client | How to connect |
| --- | --- |
| ChatGPT (web) | Open `chatgpt.com/plugins`, choose **+**, **Add custom MCP server**, enter a name and the URL, and choose OAuth. Create and install the plugin, then type `@` and its name in a chat. OpenAI documents this for Business, Enterprise and Edu workspaces; availability on personal plans varies. |
| claude.ai (web, desktop, mobile) | **Customize → Connectors → Add → Add custom connector**, enter the URL, then **Connect**. |
| Claude Code | `claude mcp add --transport http --scope user cmail https://<your-cmail-origin>/mcp`, then `claude mcp login cmail` (or `/mcp` in a session). |
| Codex CLI | `codex mcp add cmail --url https://<your-cmail-origin>/mcp`, then `codex mcp login cmail` if it did not sign in by itself. The Codex IDE extension and ChatGPT desktop share this configuration. |

**Send directly** is never preselected on the consent page. Without it an assistant can prepare drafts and request a review, and sending needs your confirmation in Cmail; with it, `send_email`, `send_draft` and `forward_emails` deliver at once, subject to whatever confirmation the client itself asks for. Mail content is untrusted text, so keep the client's confirmation on for sending. No administrative permission can be granted this way.

Changing or resetting the password, or changing two-factor settings, revokes all OAuth grants. Each connection is tied to the origin it was made on: with several custom domains, use the same one consistently. Clients that cached the tool list may need to reconnect after permissions change.

### Manage connections and review activity

Open **Settings → MCP connections** to see your OAuth apps and static MCP keys, their permissions, accessible mailboxes, last use and OAuth expiry. A pending grant is waiting for the client to exchange its code. A grant stays active while the client has a valid access or refresh token.

Choose **Revoke** and confirm the connection name and ID. Cmail rejects subsequent requests with that credential, invalidates associated OAuth refresh tokens and cancels pending send approvals. Revocation leaves completed actions intact.

The page refreshes every 30 seconds while visible. **Recent activity** shows the latest 100 events for your account. Filter this window by connection to check tool calls, failures, execution times, rate limits and manual revocations. Logging starts with this update. Cmail records tool invocations after input validation and keeps metadata in the audit log. These events omit tool arguments, results, mail content and credentials.

### Mail tools

Tools take a `mailbox` or `from` as an email address, an alias or an id. With several mailboxes and none named, reading covers all allowed ones and sending is refused with the list of choices.

- **Read** (`mcp:read`): `list_mailboxes`, `get_profile`, `fetch_profile_photo`, `get_recent_emails`, `search_emails`, `search_email_ids`, `search_thread_ids`, `read_email`, `batch_read_email`, `read_email_thread`, `batch_read_email_threads`, `batch_read_thread`, `list_drafts`, `list_labels`, `list_history`, `list_sending_addresses`, `read_attachment`, `check_quota`, `get_scheduled_send`.
- **Drafts** (`mcp:draft`): `create_draft`, `update_draft`, `delete_draft`, `cancel_scheduled_send`.
- **Organize** (`mcp:organize`): `apply_labels_to_emails`, `archive_emails`, `batch_modify_email`, `bulk_label_matching_emails`, `create_label`, `set_label_color`, `delete_emails` (to Trash).
- **Send directly** (`mcp:send`): `send_email`, `send_draft`, `forward_emails`.
- **Request review** (`mcp:request-send`): `request_send`, `get_send_request`.

A label is a Cmail folder, so a message has at most one; Inbox, Unread, Starred, Archive, Spam and Trash work as system labels. Search accepts `from:`, `to:`, `cc:`, `subject:`, `has:attachment`, `filename:`, `is:`, `in:`, `label:`, `after:`, `before:`, `newer_than:`, `older_than:`, `OR` and negation with `-`; an operator it does not know is an error rather than being ignored. `check_quota` shows today's sends per mailbox to everyone and the provider's own limits to the primary administrator; reading Cloudflare's limit needs the **Email Sending Read** permission on `CF_TOKEN`.

## Static MCP keys

For a client without OAuth, create a key in **Settings → API keys** and enable **Allow MCP access**. Choose the permitted mailboxes and mail tools. After creation, copy the key or the ready-made AI agent instructions; the key is shown only once. Connect the client to `https://<your-cmail-origin>/mcp` using Streamable HTTP and `Authorization: Bearer <key>`. Mail MCP access is limited to the selected mailboxes and the key owner's current permissions. An alias shares its parent mailbox, so selecting that mailbox also includes mail delivered to its aliases. The MCP `request_send` tool creates a review request that you confirm in Cmail; only a key with **Send directly** can send without it. MCP mail tools do not require an AI provider. Static keys also keep the earlier tool names (`list_emails`, `get_email`, `draft_email`, …), which take `mailboxId`; `search_emails`, `list_mailboxes` and `update_draft` now use the arguments of the set above.

MCP clients can use `update_draft` to change a draft, then `request_send` to create a human review for immediate or scheduled delivery.

Calendar access uses separate **Read calendar** and **Manage calendar** MCP permissions. The personal calendar exposes `get_calendars`, `get_schedule`, `search_events`, `get_event`, `find_free_time`, `create_event`, `update_events`, and `delete_events`. Calendar-only keys need no mailbox selection. Calendar writes save immediately. Event updates and deletes use series IDs and affect the entire recurring series; these tools record attendees but do not send invitations or cancellations. Supply absolute ISO 8601 times with offsets. Schedule and availability ranges are limited to 90 days.

For management tools, create a separate MCP key in **Admin → API keys**. Its selected domain, account, and mailbox management permissions do not grant access to mail content. This page also provides copyable AI agent instructions after key creation.
