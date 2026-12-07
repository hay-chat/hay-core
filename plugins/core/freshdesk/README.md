# Freshdesk plugin

Connects a [Freshdesk](https://www.freshworks.com/freshdesk/) helpdesk to Hay so the agent can find
a customer and their recent tickets, open a ticket for the team, add private notes, reply, assign,
change status/priority/tags, and answer from the help center. It also answers core's hand-off
ticket routes (`tickets` capability), so Hay.chat can raise a Freshdesk ticket when nobody on the
team is available.

Archetype A: a thin SDK entry (`src/index.ts`) that spawns a local Node MCP server (`mcp/`) calling
the [Freshdesk REST API v2](https://developers.freshdesk.com/api/) with native `fetch`.

## How it connects

Two settings:

- **Freshdesk subdomain**: `acme` for `acme.freshdesk.com` (the full address is accepted too).
- **API key**: the API key of the Freshdesk agent Hay.chat acts as (agent avatar → **Profile
  settings** → **View API key**). Stored encrypted.

Calls use HTTP Basic auth with the API key as username and `X` as password, against
`https://<subdomain>.freshdesk.com/api/v2`. The connection is checked with
`GET /api/v2/agents/me`. Everything the agent does is done as that agent, within that agent's
Freshdesk role, so give it a role that can view contacts, edit tickets and see solutions. A
dedicated agent seat (for example "Hay.chat") keeps the history readable.

Outbound traffic is limited to `<subdomain>.freshdesk.com` (`network.egress`, from the config).

## Tools

| Tool                        | Risk                  | What it does                                                                                                      |
| --------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `freshdesk_find_contact`    | read, customer data   | Email or phone → contact + 5 most recently updated tickets                                                        |
| `freshdesk_get_ticket`      | read, customer data   | Ticket by number: status, priority, assignment, tags, description, last 5 public messages                         |
| `freshdesk_create_ticket`   | write (`note`)        | Open a chat ticket (neutral description; summary + transcript as a private note), priority, group, tags           |
| `freshdesk_add_note`        | write (`note`)        | Private note on a ticket                                                                                          |
| `freshdesk_reply_to_ticket` | write (`other_write`) | Public reply (Freshdesk emails the customer)                                                                      |
| `freshdesk_assign_ticket`   | write (`other_write`) | Assign to an agent (email, name or id) and/or a group (name or id); ambiguous names return candidates             |
| `freshdesk_update_ticket`   | write (`other_write`) | Status (open/pending/resolved/closed, also PT words), priority, add/remove tags (merged, never replaced)          |
| `freshdesk_search_articles` | read                  | Help center search; only published articles in folders visible to all users                                       |

Names follow Zendesk's (`get_ticket`, `create_ticket`, `update_ticket`) with a `freshdesk_` prefix:
tool names are global in an organisation, and core already has a `create_ticket` tool.

Identity rules (`@hay/plugin-sdk/identity`):

- `freshdesk_find_contact` and `freshdesk_get_ticket` are customer data: core runs them only for a
  verified customer (or staff), and they return only that customer's own records.
- Reply, assign and update load the ticket with its requester first and continue only for staff or
  the verified requester. A typed email/phone is not enough (ticket numbers are sequential).
- `freshdesk_add_note` also accepts the requester's email or phone typed by the customer.
- Removing tags (`remove_tags`) is staff only.
- A verified customer can only open a ticket as themselves. A ticket opened for an unverified
  caller is tagged `hay_identity_unverified` and its private note starts with "Identity not
  verified". The customer-visible description is always a neutral line, never model-written text.
- Ambiguous agent names return ids and names only, never agent emails.

Private notes are never returned by `freshdesk_get_ticket`. Conversations are listed oldest first,
100 per page, so it reads every page (up to 10) to show the latest five.

## Hand-off tickets

- `POST /tickets/form`: groups (`GET /groups`), priority, ticket type and custom fields (dropdown,
  checkbox, number, text, paragraph) from `GET /ticket_fields`.
- `POST /tickets/create`: creates a ticket (source Chat, status Open, tag `hay_chat_handoff`)
  whose description is a short neutral line, then adds the team summary, contact details, the
  Hay.chat link and the transcript as a **private note**. It returns the agent link
  (`https://<subdomain>.freshdesk.com/a/tickets/<id>`). If the note fails the ticket is still
  reported (so core does not raise a second one) and the worker logs a warning.

## API reference used

All from https://developers.freshdesk.com/api/:

- Authentication, rate limits (429 + `Retry-After`), error body `{ description, errors[] }`
- `GET /contacts?email|phone|mobile=`, `GET /tickets?requester_id=&updated_since=&order_by=updated_at`
- `GET /tickets/{id}?include=requester`, `GET /tickets/{id}/conversations`
- `POST /tickets`, `PUT /tickets/{id}`, `POST /tickets/{id}/notes`, `POST /tickets/{id}/reply`
- `GET /agents?email=`, `GET /agents`, `GET /groups`, `GET /agents/me`, `GET /ticket_fields`
- `GET /search/solutions?term=` and folder visibility values (1 = all users)

Assumed, not in the API docs: the public article link
`https://<subdomain>.freshdesk.com/support/solutions/articles/<id>` (Freshdesk's own help
portal uses this pattern; custom portal domains were not checked).

Limits: Freshdesk's ticket list only returns the last 30 days unless `updated_since` is set, so
recent tickets cover the past 365 days; archived tickets (closed and inactive for 120 days) are
not listed. Agent and group lookups read the first 100 of each.

## Requests and retries

`mcp/lib/client.js` retries 429 (honouring `Retry-After`, capped at 5 s) for any method and
5xx/network errors for GET only. A failed write returns `OUTCOME_UNKNOWN` rather than being
replayed, so a reply is never sent twice.

## Build and test

```bash
npm run build --workspace=plugins/core/freshdesk
npm run test  --workspace=plugins/core/freshdesk   # vitest: mocked fetch, tool risk, i18n
```

The `mcp/` server has its own dependencies (`@modelcontextprotocol/sdk`, `zod`).
`scripts/build-plugins.sh` runs `npm install` inside `mcp/` when `mcp/node_modules` is missing, so
`mcp/node_modules` is gitignored, not committed. Building by hand: `cd mcp && npm install --omit=dev`.
