# Gorgias plugin

Connects a [Gorgias](https://www.gorgias.com) helpdesk to Hay so the agent can look a customer up with
their recent tickets, hand a conversation to the team as a ticket with a summary, and work an existing
ticket: public reply, internal note, assign to a team or agent, tag, open / close / snooze.

It also answers core's hand-off ticket routes (`tickets` capability): when nobody on the team can take
a conversation, core raises one Gorgias ticket with its own summary and transcript (`src/tickets.ts`).

Plugin id `hay-plugin-gorgias`. Archetype A: a local MCP server in `mcp/` over the Gorgias REST API
(`https://<subdomain>.gorgias.com/api/…`).

## How it connects

Two connection modes, chosen with **Connection mode**:

- **Connect with Gorgias** (OAuth2, the default when the server has the app): the merchant enters their
  subdomain, clicks Connect and approves Hay.chat in Gorgias. Every Gorgias account has its own OAuth
  endpoints (`https://<subdomain>.gorgias.com/oauth/authorize` and `/oauth/token`), so the URLs use
  core's `{shop}` placeholder, which core fills from the `shopDomain` config field. That field
  therefore holds the bare subdomain (`acme`), and on save Hay refuses a full address in this mode.
  Access tokens last 24 hours; core refreshes them with the refresh token (`offline` scope).
  Scopes: `offline users:read customers:read tickets:read tickets:write tags:write`.
- **API key** (private use): the email of a Gorgias user plus an API key from Settings → REST API →
  Create API key, sent as HTTP Basic (`email:key`). The key acts with that user's role.

On save Hay reads the connected user (`GET /api/users/0`). Notes, replies and hand-off tickets are
written as that user (Gorgias is deprecating notes from unknown senders, which show as "Gorgias Bot").

### Server setup for OAuth

Gorgias requires OAuth2 for public apps, which go through Gorgias' app review. Register the app in the
Gorgias developer portal (partners account); Gorgias emails a one-time link with the client id and
secret. The redirect URL is `${API_URL}/oauth/callback`. Then set:

| Variable                | Value                                                     |
| ----------------------- | --------------------------------------------------------- |
| `GORGIAS_CLIENT_ID`     | The app's client id. Unset = only the API key mode works. |
| `GORGIAS_CLIENT_SECRET` | The app's client secret.                                  |

Before approval the flow can be tested on a sandbox account through the app's preview
(`https://<subdomain>.gorgias.com/app/settings/integrations/app/<client_id>`).

## Tools

One tool per support step, not per endpoint. Names are prefixed `gorgias_`.

| Tool                            | Risk                | What it does                                                                                                                                                      |
| ------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gorgias_find_customer`         | read, customer data | Email → profile (name, other emails, phones, language, the team's note) + 5 most recently updated tickets. Falls back to secondary email channels.                |
| `gorgias_get_ticket`            | read, customer data | Ticket number (`1234`, `#1234`, a link) → status (open / closed / snoozed), assignee, team, tags, last 10 messages. Internal notes only for staff.                |
| `gorgias_create_ticket`         | note                | Hand-off: ticket for the customer's email with the summary (and transcript) as an internal note, tagged `hay-handoff`; optional priority, team and agent by name. |
| `gorgias_add_note`              | note                | Internal note on a ticket.                                                                                                                                        |
| `gorgias_reply_to_ticket`       | other_write         | Public reply on the channel and integration of the customer's last message (addresses swapped). Refuses tickets the customer never wrote on.                      |
| `gorgias_assign_ticket`         | other_write         | Team and/or agent by name (agents also by email), or unassign.                                                                                                    |
| `gorgias_tag_ticket`            | other_write         | Adds tags (comma list or array), max 10.                                                                                                                          |
| `gorgias_set_ticket_status`     | other_write         | open / closed / snoozed (synonyms understood). Snooze = closed + `snooze_datetime` (a date, an ISO time or a number of days).                                     |
| `gorgias_list_teams_and_agents` | read                | Teams with members and active agents (no staff emails), to pick an assignee.                                                                                      |

Who may act on a ticket (`assertTicketAccess` in `mcp/lib/gorgias.js`, same rule as the SDK's
`assertRecordAccess`): staff always; the verified customer when the ticket's customer has their email
or phone; otherwise the customer must give the email on the ticket (`customer_email`). Writes check
first and never run when the check fails. Names that match several teams or agents are returned as
candidates, never guessed.

Deliberately absent: deleting tickets or customers, editing customer profiles, macros, rules, views
(views are the team's queues, not a support step) and store-wide ticket search.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `AUTH_FAILED` (key revoked,
connection expired), `SCOPE_MISSING` (the user's role), `NOT_FOUND`, `BAD_INPUT` (with Gorgias' field
errors), `PRECONDITION`, `RATE_LIMITED`, `PROVIDER_DOWN`, `OUTCOME_UNKNOWN` (a write that may have gone
through; never replayed). Rate limits: 40 requests / 20 s with an API key, 80 / 20 s with OAuth; a 429
is retried after `Retry-After` (up to 10 s, 3 times).

## Build & test

```bash
npm run build --workspace=plugins/core/gorgias   # tsc for src/
npm test      --workspace=plugins/core/gorgias   # vitest: src unit tests, mocked-fetch tool tests, stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod`, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Known limitation

The MCP server receives the OAuth access token when it starts. A worker kept busy for more than 24
hours keeps the old token and gets `AUTH_FAILED` until it restarts (the SDK cannot yet hand a refreshed
token to a running stdio server). The hand-off ticket routes read the token per request and are not
affected.

## Assumptions to verify against a live account

Checked against developers.gorgias.com (reference + tutorials, December 2026); no account was
available to test a call. Each is marked `TODO(verify)` in the code.

- Core's token requests send `client_id`/`client_secret` in the form body; the Gorgias tutorial shows
  HTTP Basic (`curl -u`). Most OAuth servers accept both.
- `channel_type=email&channel_address=` on `GET /api/customers` matches a customer's secondary emails.
- Replies on non-email channels (chat, SMS, social): built from the last customer message's channel,
  integration and swapped addresses; only the email case is documented.
- Snoozing is `status: closed` plus a future `snooze_datetime`.
- `tags:write` is needed to add a tag that does not exist yet.
- The helpdesk link `https://<subdomain>.gorgias.com/app/ticket/<id>`.
- A hand-off ticket without a customer email (phone only) is accepted.
