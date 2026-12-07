# Intercom plugin

Connects an [Intercom](https://www.intercom.com) workspace to Hay as a helpdesk: the agent can find
a customer and their conversations, hand a conversation to the human team with a summary, add
internal notes, reply, assign, tag, close/snooze/reopen, and answer from published Help Center
articles. It is also a **hand-off target** (`tickets` capability): when nobody in Hay.chat can take
a conversation, core asks this plugin to open it in Intercom.

Not a channel: customers do not chat with the Hay agent through the Intercom Messenger (see
"Two-way channel" below).

## Why a local MCP server, not Intercom's hosted one

Intercom hosts an MCP server (`https://mcp.intercom.com/mcp`, EU `https://mcp.eu.intercom.com/mcp`,
OAuth or bearer token, no AU). Its tools are `search`, `fetch`, `search_conversations`,
`get_conversation`, `search_contacts`, `get_contact`, companies, articles, `create_article`,
`update_article` and `add_internal_note`. It cannot reply, assign, tag, close, snooze or open a
conversation, so it cannot run a hand-off, and it returns raw objects. This plugin ships a small
local server over the REST API instead (archetype A).
Source: https://developers.intercom.com/docs/guides/mcp

## How it connects

**Connection mode**:

- **Connect with Intercom** (default): Hay.chat's public Intercom app. Core runs the OAuth flow:
  authorize at `https://app.intercom.com/oauth`, exchange at
  `https://api.intercom.io/auth/eagle/token` (form fields `code`, `client_id`, `client_secret`;
  Intercom ignores the extra standard OAuth fields core sends). Intercom issues no refresh token; the
  token lasts until the workspace uninstalls the app. Permissions are set on the app in the
  Developer Hub, not requested per flow, so `scopes` is empty.
- **Access token**: the token of a private app the merchant creates in their own Developer Hub
  (Configure → Authentication). Stored encrypted.

The token is passed to the MCP server as `INTERCOM_ACCESS_TOKEN`. Every write needs an `admin_id`:
the server uses the teammate the token belongs to (`GET /me`), so notes, replies and assignments
show as that teammate.

**Data region** (Advanced): US (`api.intercom.io`, default), Europe (`api.eu.intercom.io`) or
Australia (`api.au.intercom.io`). A workspace must be called on its own region's host. The OAuth
authorize page is the US one; EU/AU teammates choose their region on the Intercom sign-in page
(Intercom's docs say Google sign-in on the wrong regional host fails).

**Hand-off team**: name of the Intercom team that receives conversations handed off by the agent's
`intercom_hand_off_to_team` tool. The core hand-off (`tickets`) uses the team/teammate/tags the
merchant prefills in the hand-off settings instead.

On save Hay calls `GET /me` to check the token.

### Server setup for OAuth

Create a public app in the Intercom Developer Hub (https://app.intercom.com/a/apps/_/developer-hub):

1. Redirect URL: `${API_URL}/oauth/callback` (HTTPS).
2. Permissions (Authentication page): Read and list users and companies, Write users and companies
   (creates a lead on hand-off and tags), Read one user and one company, Read conversations, Write
   conversations, Read admins, Read tags, Write tags, Read and List articles.
3. Set on the Hay server:

| Variable                 | Value                                                          |
| ------------------------ | -------------------------------------------------------------- |
| `INTERCOM_CLIENT_ID`     | The app's Client ID. Unset = only the access-token mode works. |
| `INTERCOM_CLIENT_SECRET` | The app's Client secret.                                       |

A public app used by other workspaces must pass Intercom's app review.

## Tools

One tool per support step, not per endpoint. All prefixed `intercom_`.

| Tool                               | Risk                 | What it does                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `intercom_find_customer`           | read (customer data) | Email, phone or contact id → profile (custom attributes for staff only) and the 5 most recent conversations (status, assignee, tags, ticket state)                                                                                                                                                                    |
| `intercom_get_conversation`        | read (customer data) | Conversation id or inbox link → status, assignee, tags and the last 15 messages in plain text. Customers see only `comment`, `open`, `close` and `assign_and_reopen` parts; notes and other parts for staff only         |
| `intercom_hand_off_to_team`        | other_write          | Finds the contact (or creates a lead), opens a conversation from the customer, adds the summary as an internal note, assigns it to a team (or the configured hand-off team), tags it `hay_chat_handoff`. Steps after the conversation exists report `warnings` instead of failing, so a retry never opens a duplicate |
| `intercom_add_note`                | note                 | Internal note on a conversation                                                                                                                                                                                                                                                                                       |
| `intercom_reply_to_customer`       | other_write          | Public reply on a conversation, as the connected teammate                                                                                                                                                                                                                                                             |
| `intercom_assign_conversation`     | other_write          | Assign to a team or teammate by name or teammate email (accents and case ignored; ambiguous names return candidates), optional note                                                                                                                                                                                   |
| `intercom_tag_conversation`        | other_write          | Tags by name; existing tags matched case-insensitively, new names created                                                                                                                                                                                                                                             |
| `intercom_set_conversation_status` | other_write          | Close (optional closing message), snooze (`snooze_until` ISO, no offset = UTC, or `snooze_hours`, max 90 days) or reopen                                                                                                                                                                                              |
| `intercom_search_help_articles`    | read                 | Published Help Center articles matching a phrase: title, link and up to 3,000 characters of text                                                                                                                                                                                                                      |
| `intercom_list_teams`              | read                 | Teams with members, teammates with an inbox seat and who is away                                                                                                                                                                                                                                                      |

Who may act on what: staff (dashboard playground) on anything; a verified customer only on their own
contact and conversations (email or phone match, via `@hay/plugin-sdk/identity`); an unverified
customer on nothing that takes a conversation id. Hand-off works for an unverified customer (they
give their email), but a verified customer can only hand off as themselves. An unverified hand-off
always opens from a **new lead** (never the existing contact with that email, so nothing is posted in
their name), is tagged `hay_identity_unverified`, and its internal note starts with "Identity not
verified".

The part types shown to customers are an allow-list (Intercom publishes no full list of
`part_type` values): a type Intercom adds later stays hidden until it is added here.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`. GETs retry network
errors, 429 and 5xx; writes retry only 429 (Intercom refused them) and turn a 5xx or a timeout into
`OUTCOME_UNKNOWN`. A 429 waits until `X-RateLimit-Reset` (at most 10 s). Limits: 10,000 calls a
minute per app, 25,000 per workspace, enforced in 10-second windows.

## Hand-off tickets (`tickets` capability)

`POST /tickets/form` offers the workspace's teams, teammates with an inbox seat, and tags.
`POST /tickets/create` finds the requester's contact (a user before a lead) or creates a lead, opens
a conversation from them with the subject as the opening message, adds an internal note (summary,
contact details, Hay.chat link, transcript), assigns the team and/or teammate, and tags it
`hay_chat_handoff` plus the prefilled tags. The ticket id core stores is the Intercom conversation
id; `ticketUrl` is the inbox link
(`https://app[.eu|.au].intercom.com/a/inbox/<app id_code>/inbox/shared/all/conversation/<id>`) when
`GET /me` returns the workspace's `app.id_code`. Every request has a 15 s timeout. A hand-off is a
conversation, not an Intercom ticket: conversations work on every plan with no
ticket type to set up. TODO: offer Customer ticket types (`GET /ticket_types`, `POST /tickets`).

## Two-way channel (not in v1)

What making Intercom a channel (customers chat in the Intercom Messenger, Hay answers) would take:

- **Inbound**: subscribe the app to webhook topics `conversation.user.created` and
  `conversation.user.replied` (and `conversation.admin.*` to stop answering once a human replies).
  Verify `X-Hub-Signature` (HMAC-SHA1 of the raw body with the app's client secret), dedupe on the
  conversation part id, ignore admin/bot echoes and notes.
- **Outbound**: `POST /conversations/{id}/reply` as a dedicated bot teammate (`admin_id`), plus
  assignment/close sync for hand-off.
- **Conflict with Fin**: workspaces running Intercom's own AI agent (Fin) or Workflows would both
  answer; the merchant needs a Workflow that routes conversations to Hay's bot teammate.
- Webhooks are configured per app in the Developer Hub (one HTTPS endpoint for every workspace that
  installed the app), so core needs a webhook router keyed on the workspace id to the right org
  (the payload's `app_id` per community examples; not confirmed in the reference).

## Build & test

```bash
npm run build --workspace=plugins/core/intercom   # tsc for src/
npm test      --workspace=plugins/core/intercom   # vitest: mocked-fetch tool tests, tickets, stdio list-tools smoke
```

`mcp/` is plain CommonJS (`@modelcontextprotocol/sdk` + `zod`, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Checked against the docs, not against a live workspace

Endpoints and payloads follow the API 2.18 OpenAPI description (github.com/intercom/Intercom-OpenAPI)
and developers.intercom.com. There was no workspace to test against. Marked `TODO(verify)` in code:

- Contact search by `email`/`phone` with `=` matches the stored value exactly; emails are sent
  lowercased, phones as typed.
- Assigning a teammate after a team keeps the team assignee.
- Intercom accepts a new lead whose email an existing user already has (unverified hand-offs).
- The inbox link shape for `ticketUrl` (from Intercom's community forum, not the API docs).
- Whether the token exchange accepts core's form-encoded body with the extra `grant_type`,
  `redirect_uri` and `code_verifier` fields (the docs list only `code`, `client_id`, `client_secret`).
