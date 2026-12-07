# Help Scout plugin

Connects a [Help Scout](https://www.helpscout.com) account to Hay so the agent can work with the
team's help desk: look a customer and their conversations up, hand a conversation to the team with a
summary, add internal notes, reply to the customer, assign, tag and change status, and (optionally)
search the merchant's Help Scout Docs articles.

Uses the [Inbox API 2.0](https://developer.helpscout.com/mailbox-api/) (called "Mailbox API" in
older docs) and the [Docs API](https://developer.helpscout.com/docs-api/).

## How it connects

Two connection modes, chosen with **Connection mode**:

- **Connect with Help Scout** (OAuth Authorization Code, the default when the server has the app):
  the merchant clicks Connect and approves Hay.chat. Help Scout has no scopes: the token acts with the
  permissions of the Help Scout user who approved. Core stores the tokens and refreshes them (access
  tokens last 2 days; each refresh returns a new refresh token).
- **Your own Help Scout app** (Client Credentials): the merchant creates an app in Help Scout (Your
  Profile → My Apps → Create My App; any redirect URL) and pastes the **App ID** and **App Secret**.
  The MCP server mints its own 2-day tokens, renews them before they expire and once more on a 401.
  It acts as the user who created the app.

On save Hay lists the account's inboxes (`GET /v2/mailboxes`): the call every hand-off starts with,
so a connection that passes can also create conversations. A connection whose user sees no inbox is
refused with a message saying so.

**Inbox for hand-offs**: name or id of the inbox new conversations go to. Optional when the account
has one inbox; with several and none set, the agent is asked to name one.

**Docs API key** (optional): the Docs API is separate and uses a per-user key (Help Scout: Your
Profile → Security and Access → Docs API), sent as the Basic-auth username. Without it the
`helpscout_search_docs` tool is not offered. **Docs site ID** (advanced) limits search to one site.

### Server setup for OAuth

Register one app for the whole Hay server in Help Scout (Your Profile → My Apps → Create My App)
with the redirection URL `${API_URL}/oauth/callback`. Then set:

| Variable                  | Value                                                         |
| ------------------------- | ------------------------------------------------------------- |
| `HELPSCOUT_CLIENT_ID`     | The app's App ID. Unset = only the own-app mode is offered.   |
| `HELPSCOUT_CLIENT_SECRET` | The app's App Secret.                                         |

Authorization URL `https://secure.helpscout.net/authentication/authorizeClientApplication`, token
URL `https://api.helpscout.net/v2/oauth2/token` (form-encoded `authorization_code` and
`refresh_token` grants).

## Tools

One tool per support step, not per endpoint. Names are prefixed `helpscout_`.

| Tool                                | Risk          | What it does                                                                                                                                     |
| ----------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `helpscout_find_customer`           | read, customer data | Email → profile (name, emails, phones, company, conversation count) + 5 most recent conversations, open ones in the summary. Verified customer only |
| `helpscout_get_conversation`        | read, customer data | Number (`#1234`), id or Help Scout link → status, assignee, tags, dates, latest messages. Verified customer's own only                      |
| `helpscout_create_conversation`     | write: note   | Hand-off: creates the conversation (customer thread with their words; a neutral line if unverified) in the right inbox, then an internal note with the agent's summary; tag `hay-handoff` |
| `helpscout_add_note`                | write: note   | Internal note on a conversation                                                                                                                  |
| `helpscout_reply_to_customer`       | write: other_write | Reply emailed to the customer (or a draft for the team); optional status after                                                              |
| `helpscout_assign_conversation`     | write: other_write | Assign by teammate email or name (accent/case-insensitive, ambiguous names return candidates), user/team id, or "nobody"                  |
| `helpscout_tag_conversation`        | write: other_write | Add/remove tags; sends the merged list because Help Scout replaces all tags                                                                 |
| `helpscout_set_conversation_status` | write: other_write | active / pending / closed, with synonyms (open, waiting, solved…)                                                                           |
| `helpscout_list_mailboxes`          | read          | Inboxes the connection can use                                                                                                                   |
| `helpscout_search_docs`             | read          | Docs search (published articles; customers get public collections only) with the text of the top 3. Only with a Docs API key                     |

Who may act on what (checked in the tools, before any write):

- Staff (dashboard playground) may act on any conversation and also see internal notes, the
  conversation preview, the Help Scout link and the customer's private "Background" notes.
- A verified customer only reaches conversations whose customer email is theirs, and only sees the
  messages they were sent (no notes, phone call logs, line items, forwards or drafts). Ambiguous
  teammate matches list ids and names only, never teammates' emails.
- Reading a conversation, replies, assignment, tags and status need staff or the conversation's
  verified customer. A typed email is not enough (numbers are sequential, emails easy to know), and an
  unverified caller is refused before Help Scout is asked, so the answer is the same whether or not
  the number exists.
- An unverified visitor can add an internal note only after giving the email the conversation was
  opened with (`customer_email`), matched with `@hay/plugin-sdk/identity`.
- Anyone can hand off with the email they give (the team replies to that address). When nobody
  verified the caller owns it, the conversation's customer thread is a neutral line (Help Scout files
  it under the existing customer with that email, so nothing model-written appears in their name),
  the request goes in the internal note after "Identity not verified", and the conversation is tagged
  `hay-identity-unverified`.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next step, `BAD_INPUT`, `PRECONDITION` (not the customer's conversation, ambiguous inbox/user,
100-thread limit or locked conversation, 412), `AUTH_FAILED`, `SCOPE_MISSING` (user lacks a
permission or inbox access), `RATE_LIMITED`, `PROVIDER_DOWN`, `OUTCOME_UNKNOWN` (a write timed out or
got a 5xx; never replayed).

Retries: 429 for any method (waits `X-RateLimit-Retry-After`), 5xx and network errors for GET only.
Help Scout counts writes and v3 searches as 2 requests against a per-account, per-minute limit.

Deliberately absent: deleting conversations or customers, editing customer profiles, inbox and
workflow configuration, saved replies, reports.

## Build & test

```bash
npm run build --workspace=plugins/core/help-scout   # tsc for src/
npm test      --workspace=plugins/core/help-scout   # vitest: mocked-fetch unit tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Assumptions to verify against a live account

Checked against developer.helpscout.com; there was no account to test against.

- Thread `text` is sent as simple HTML (`<p>`, `<br>`, escaped). The docs do not say whether it is
  HTML or plain text; Help Scout returns thread bodies as HTML.
- The authorize URL documents only `client_id` and `state`; core also sends `response_type` and
  `redirect_uri`, assumed to be ignored. The token exchange documents `code`, `client_id`,
  `client_secret`, `grant_type`; core also sends `redirect_uri`.
- A bare number is read as the conversation number first (`GET /v2/conversations?number=`), then as
  the internal id.
- Customer search uses the documented `query=email:(address)` form.
- `GET /v2/customers` (list) is deprecated (sunset 2027-03-01); this plugin uses
  `GET /v3/customers/search`, which needs the "Access the contacts and companies directory"
  permission. `GET /v2/customers/{id}` has no v3 successor yet.
