# Movidesk plugin

Connects a [Movidesk](https://www.movidesk.com/) (Zenvia) help desk to Hay so the agent can find a
customer and their recent tickets, read a ticket's public history, open a ticket for the team, and
add a public reply or an internal note. It also answers core's hand-off ticket routes (`tickets`
capability), so Hay.chat can raise a Movidesk ticket when nobody on the team is available.

Archetype A: a thin SDK entry (`src/index.ts`) that spawns a local Node MCP server (`mcp/`) calling
the Movidesk public API v1 with native `fetch`.

## How it connects

Two settings:

- **API key** (`token`): Configurações → Conta → Parâmetros → Ambiente → "Gerar nova chave".
  Stored encrypted. Generating a new key disables the old one.
- **Agent email** (`agentEmail`): the Movidesk agent Hay.chat writes as. The worker resolves it to
  the agent's person id (`GET /persons?$filter=Emails/any(...)`, profile agent or agent+client),
  which doubles as the credential check in `onValidateAuth`, and passes it to the MCP server as
  `MOVIDESK_AGENT_ID`. It is the `createdBy` of every ticket and action Hay.chat writes.

No server env vars. Outbound traffic is limited to `api.movidesk.com` (`network.egress`).

### The key is in the query string

Movidesk authenticates with `?token=<key>` on every request, so the key is part of each URL:

- Nothing logs a request URL. Worker log lines carry no URL and no Movidesk error text beyond the
  redacted message.
- Every error message built from a Movidesk response goes through `redact` (removes the key and any
  `token=` value) in both `src/movidesk.ts` and `mcp/lib/client.js`.
- Network errors report the error class only (`TypeError`), never its message or `cause`, which
  can quote the URL. Error `details` carry the path without its query string.
- Tests assert the key never appears in tool output or hand-off results.

## Tools

| Tool                     | Risk                  | What it does                                                                                               |
| ------------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------- |
| `movidesk_find_customer` | read, customer data   | Email → client person (name, emails, phones, organizations) + 5 most recently updated tickets             |
| `movidesk_get_ticket`    | read, customer data   | Ticket by number: status, category, urgency, assigned or not, last 5 public non-deleted actions           |
| `movidesk_create_ticket` | write (`note`)        | Open a public ticket: neutral public action + internal action with summary/transcript, tags, in one POST  |
| `movidesk_add_reply`     | write (`other_write`) | Public action on the ticket (shows in the customer's history; Movidesk may email it)                      |
| `movidesk_add_note`      | write (`note`)        | Internal action on the ticket (team only)                                                                  |

Identity rules (`@hay/plugin-sdk/identity`):

- `movidesk_find_customer` and `movidesk_get_ticket` are customer data: core runs them only for a
  verified customer (or staff), and they return only that customer's own records.
- Reply and note load the ticket first and continue only for staff or a verified customer who is a
  client on the ticket. A typed email/phone is never enough. An unverified caller is refused before
  any request is made.
- A verified customer can only open a ticket as themselves. A ticket opened for an unverified caller
  is tagged `hay_identity_unverified` and its internal action starts with "Identity not verified".
  The internal action always lists the email/phone given. For an unverified caller who gave an
  email, the typed phone is kept out of the client person record (so a new person is built from
  the same fields whether or not the email is known).
  The public action is always a neutral line, never model-written text. The tool answers the same
  whether or not a client with that email already existed.
- A verified customer gets the same `NOT_FOUND` for a ticket that does not exist and one that is
  not theirs, so ticket numbers cannot be probed.
- A person whose profile is agent-only is never used as a ticket's client.
- `movidesk_get_ticket` returns no internal actions, deleted actions, tags, owner team, or staff
  names/emails.

## Hand-off tickets

- `POST /tickets/form`: category, urgency and tags as text. Movidesk documents no API for listing
  categories or urgencies, so nothing is fetched (saves the 10 req/min budget).
- `POST /tickets/create`: finds the client person by email (or registers a new one), then creates
  a public ticket (tag `hay_chat_handoff`) with a neutral public action and an internal action
  holding the summary, contact details, Hay.chat link and transcript, all in one POST. No ticket URL
  is returned (the agent-portal address depends on the account's subdomain, which the API key does
  not reveal).

## API reference used

- Tickets: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
  (mirror: https://support.zenvia.com/kb/en/article/510136/tickets-api-enterprise)
  - `GET /tickets?id=`, `GET /tickets` with `$select` (required for lists), `$filter`
    (`clients/any(client: client/id eq '1')`), `$orderby`, `$top`
  - `POST /tickets?returnAllProperties=false` (required: `type`, `createdBy`, `clients`, `actions`;
    returns the new id)
  - `PATCH /tickets?id=`: partial; an action without `id` is inserted; clients left out of a PATCH
    are removed, so `clients` is never sent
  - Ticket `type`/action `type` 1 internal, 2 public; `baseStatus` values; 90-day window
    (`/tickets/past` for older)
  - 10 requests/min; 429 + 60 s lock-out after 3 failed requests, `retry-after` header
- People: https://atendimento.movidesk.com/kb/en/article/189/movidesk-api-people
  - `GET /persons?$filter=Emails/any(e: e/email eq '...')`, `POST /persons`
    (`isActive`, `personType`, `profileType`, `businessName`, `emails[]`, `contacts[]`)

Not verified against a live account (check before production):

- That a PATCH carrying only the new action keeps the ticket's existing actions. The docs say an
  action without `id` is inserted and only name clients and time entries as removed when omitted,
  but also say a list in a PATCH "always overwrites" its items.
- The `createdBy: { id }` shape (only `id`, no `personType`/`profileType`) on tickets and actions.
- The email/contact type names used when registering a person (`"Profissional"`,
  `"Telefone celular"`), that `POST /persons` without `id` lets Movidesk assign one, and the shape
  of its response (a bare id or an object with `id`; both are handled).
- The status Movidesk returns for a wrong key (401 and 403 are both treated as "key rejected") and
  for an unknown ticket id (404 and an empty body are both treated as not found). The error body
  format is undocumented; a JSON `message` or the raw text (shortened, redacted) is shown.

## Requests and retries

Movidesk allows 10 requests per minute and locks the account after 3 failed requests, so
`mcp/lib/client.js` retries little: a 429 is waited out once only when `retry-after` is at most
5 s (otherwise `RATE_LIMITED` with the wait), and a GET is retried once on 5xx/network errors.
Writes are never replayed; a failed write returns `OUTCOME_UNKNOWN`.

## Build and test

```bash
npm run build --workspace=plugins/core/movidesk
npm run test  --workspace=plugins/core/movidesk   # vitest: mocked fetch, tool risk, i18n, redaction
```

The `mcp/` server has its own dependencies (`@modelcontextprotocol/sdk`, `zod`).
`scripts/build-plugins.sh` runs `npm install` inside `mcp/` when `mcp/node_modules` is missing, so
`mcp/node_modules` is gitignored, not committed. Building by hand: `cd mcp && npm install --omit=dev`.
