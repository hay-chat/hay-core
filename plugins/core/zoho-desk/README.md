# Zoho Desk plugin

Connects a [Zoho Desk](https://www.zoho.com/desk/) help desk to Hay so the agent can find a
customer's tickets, open a ticket with its thread, hand a conversation to the team as a ticket,
reply to the customer or leave a private comment, change status and priority, and answer from the
knowledge base. It also answers core's hand-off ticket routes (`tickets` capability), so Hay.chat
can raise a Zoho Desk ticket when nobody on the team is available.

Archetype A: a thin SDK entry (`src/index.ts`) that runs a local Node MCP server (`mcp/`) calling
the [Zoho Desk REST API v1](https://desk.zoho.com/DeskAPIDocument) with native `fetch`.

## How it connects

OAuth2 with Hay.chat's own Zoho app (Zoho API Console, server-based client, **Multi-DC
enabled**). Core runs the flow and refreshes the token; the client id and secret come from the
server env `ZOHO_DESK_CLIENT_ID` / `ZOHO_DESK_CLIENT_SECRET` (`serverOnly` config fields). The
redirect URI is core's OAuth callback (`OAUTH_REDIRECT_URI`, default `<api>/oauth/callback`).

- Authorize at `https://accounts.zoho.com/oauth/v2/auth` with `access_type=offline` and
  `prompt=consent`, scopes comma-separated: `Desk.tickets.READ`, `Desk.tickets.CREATE`,
  `Desk.tickets.UPDATE`, `Desk.contacts.READ`, `Desk.contacts.CREATE` (a hand-off creates the
  contact when the customer is new), `Desk.basic.READ` (departments, connection test),
  `Desk.search.READ`, `Desk.articles.READ`, `Desk.channels.email.READ` (the department's support
  address a reply is sent from). Nothing is ever deleted.
- **Every data center connects.** Zoho sends a user of another data center back with `location`
  and `accounts-server` (e.g. `https://accounts.zoho.eu`) on the callback, and the code exchange
  and every refresh must go to that accounts server. The plugin declares
  `tokenHostFromCallbackParam: "accounts-server"`: core replaces the origin of `tokenUrl` with
  that value (path `/oauth/v2/token` kept), stores it with the connection and refreshes there.
  Core only accepts an accounts server listed in `oauthHosts` (`package.json`); for any other
  value the connection fails and nothing is sent. A callback without `accounts-server` uses
  `accounts.zoho.com`. Adding a data center means adding its accounts server to `oauthHosts` and
  its Desk host to `DATA_CENTERS`, `network.egress` and `credentials[].hosts`.
- **Data centers.** The token response's `api_domain` (e.g. `https://www.zohoapis.eu`) names the
  account's data center; `src/connection.ts` maps it onto that data center's Zoho Desk host
  (`desk.zoho.com`, `.eu`, `.in`, `.com.au`, `.jp`, `desk.zohocloud.ca`, `.sa`, `.sg`, `.ae`) and
  refuses anything else. China (a separate Zoho) and the UK (no Zoho Desk host documented) are
  not supported. `network.egress` and the credential hosts are exactly those Desk hosts.
- **Organization.** A Zoho Desk token is bound to one portal at consent time ("Organization
  Binding" in the API docs), so no `orgId` header is needed. The advanced `orgId` setting sends
  one when set (a mismatch fails with `OAUTH_ORG_MISMATCH`, which the tools explain).
- The connection test is `GET /api/v1/myinfo`.
- **Short-lived tokens.** Access tokens last 1 hour. The MCP server's env is passed as a function
  and read before every call, so the child is respawned when the token, data center or
  organization changes; the hand-off routes read the live token per request.

Everything is done as the Zoho Desk agent who connected, within that agent's profile and
department access.

## Tools

| Tool                        | Risk                    | What it does                                                                                       |
| --------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------- |
| `zoho_desk_find_tickets`    | read, customer data     | Email or phone → contact + 10 most recently updated tickets                                        |
| `zoho_desk_get_ticket`      | read, customer data     | Ticket by number (or id): status, priority, department, assignee, description, last 5 public messages |
| `zoho_desk_create_ticket`   | write (`note`)          | Hand-off: subject, neutral description, summary (+ transcript) as a private comment; creates the contact if new |
| `zoho_desk_add_reply`       | write (`other_write`)   | Public email reply from the department's support address                                           |
| `zoho_desk_add_comment`     | write (`note`)          | Private comment for the team                                                                       |
| `zoho_desk_update_ticket`   | write (`other_write`)   | Status (open / on hold / escalated / closed, also PT words) and priority (low / medium / high)      |
| `zoho_desk_search_articles` | read                    | Knowledge base search; only published articles with permission `ALL`                              |

Identity rules (`@hay/plugin-sdk/identity`):

- `zoho_desk_find_tickets` and `zoho_desk_get_ticket` are customer data: core runs them only for a
  verified customer, and they return only that customer's records.
- Every tool that opens or changes an existing ticket (get, reply, comment, update) loads it with
  its contact first and continues only for staff or the verified customer whose email or phone is
  on the ticket or its contact. An email typed in the chat is never enough. Nothing is written
  otherwise.
- A verified customer can only open a ticket as themselves; an unverified visitor can open one
  (it only adds a ticket for the team). The description the customer sees is a neutral line; the
  agent's summary and transcript go in a private comment, which starts with "Identity not
  verified" when nobody verified the caller (Zoho Desk files the ticket under the contact with the
  typed email/phone). A failed comment is reported, never retried as a second ticket.
- When several contacts share the customer's email or phone, only staff see the candidates.
- Not marked by tag: Zoho Desk tags need a separate call and scope not verified against the docs.

Private threads and comments are never returned by `zoho_desk_get_ticket`.

## Hand-off tickets

- `POST /tickets/form`: departments (`GET /departments?isEnabled=true`), priority (High, Medium,
  Low), classification (Question, Problem, Request) and category (text).
- `POST /tickets/create`: creates a Chat ticket in the prefilled department (else the **Default
  department** setting, else the portal's default, else the first enabled one) whose description
  is the conversation, creating the contact when new, then adds the team summary, contact details
  and the Hay.chat link as a **private comment**. The response's `ticketId` is the ticket number
  customers see, `ticketUrl` the agent link. If the comment fails the ticket is still reported (so
  core does not raise a second one) and the worker logs a warning.

## API reference used

All from https://desk.zoho.com/DeskAPIDocument (checked 2026-12-07):

- Getting Started (`Authorization: Zoho-oauthtoken`, `orgId`), OAuth scopes, API endpoints by
  data center, Organization Binding, Errors (`errorCode`, `message`, `errors[]`), API credits and
  concurrency limits (429 `THRESHOLD_EXCEEDED` / `TOO_MANY_REQUESTS`, `Retry-After`), Search
  semantics (comma = alternatives, trailing `*` only, 3+ characters)
- `GET /myinfo`, `GET /departments`, `GET /supportEmailAddress?departmentId=`
- `GET /contacts/search?email|phone|mobile=`, `GET /tickets/search?contactId|ticketNumber=&sortBy=`
- `GET /tickets/{id}?include=contacts,departments,assignee`, `GET /tickets/{id}/threads`,
  `GET /tickets/{id}/threads/{threadId}?include=plainText`
- `POST /tickets`, `PATCH /tickets/{id}`, `POST /tickets/{id}/sendReply` (EMAIL channel),
  `POST /tickets/{id}/comments` (`isPublic: false`)
- `GET /articles/search?_all=&sortBy=relevance`, `GET /articles/{id}` (`answer`, `portalUrl`)
- Multi-DC: https://www.zoho.com/accounts/protocol/oauth/multi-dc.html and
  `https://accounts.zoho.com/oauth/serverinfo`

Not verified against a live portal: the Multi-DC callback (`accounts-server` as a full `https://`
origin, per the Multi-DC doc) with a non-US account; the exact `api_domain` value Zoho returns for each data center
(the mapping accepts `www.zohoapis.<dc>`, `zohoapis.<dc>`, `api.zoho.<dc>` and the Desk host);
whether `Desk.contacts.CREATE` is required for a ticket that creates its contact; custom statuses
and priorities (only the system values are accepted).

Limits: customers' ticket lists show the 10 most recently updated; ticket threads show the last 5
public messages (full text for the last 3); search results include tickets and articles a few
minutes after they change (Zoho's index delay).

## Requests and retries

`mcp/lib/client.js` retries 429 (honouring `Retry-After`, capped at 5 s) for any method and
5xx/network errors for GET only. A failed write returns `OUTCOME_UNKNOWN` rather than being
replayed, so a reply is never emailed twice.

## Build and test

```bash
npm run build --workspace=plugins/core/zoho-desk
npm run test  --workspace=plugins/core/zoho-desk   # vitest: mocked fetch, tool risk, i18n, respawn
```

The `mcp/` server has its own dependencies (`@modelcontextprotocol/sdk`, `zod`).
`scripts/build-plugins.sh` runs `npm install` inside `mcp/` when `mcp/node_modules` is missing, so
`mcp/node_modules` is gitignored, not committed. Building by hand: `cd mcp && npm install --omit=dev`.
