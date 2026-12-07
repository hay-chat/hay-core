# Kommo plugin

Connects a [Kommo](https://www.kommo.com) CRM account (formerly amoCRM) to Hay so the support agent
can recognise who it is talking to (contact and their leads), hand a sales conversation to the team
as a lead, move a lead to another pipeline stage, add a note and create a task for the team.

Archetype A: a local MCP server in `mcp/` over the Kommo REST API v4, on the account's own host
`https://<subdomain>.kommo.com` (Kommo requires every call to go to the account subdomain, not
`www.kommo.com`).

## How it connects

**Long-lived token from a private integration**, the one auth method that works without Kommo's
involvement:

1. In Kommo, as an account administrator: **Settings → Integrations → Create integration**, choose
   **Private**, leave **Redirect URL** empty, save.
2. On the integration's **Keys and scopes** tab: **Generate long-lived token**, pick an expiry (1 day
   to 5 years), copy it (shown once).
3. In Hay: enter the **Kommo subdomain** (`acme` for `acme.kommo.com`) and the token.

Sent as `Authorization: Bearer <token>`. The token acts with the rights of the administrator who
created it and has no refresh token. On save Hay calls `GET /api/v4/account` to check it (401 →
expired or revoked, 402 → unpaid account, 404 → wrong subdomain).

Docs: <https://developers.kommo.com/docs/long-lived-token>,
<https://developers.kommo.com/docs/private-integration>.

### Why not OAuth (yet)

Kommo's OAuth 2.0 (access token 24 h, refresh token 3 months, rotated on every refresh; token
endpoint per account: `https://<subdomain>.kommo.com/oauth2/access_token`; consent at
`https://www.kommo.com/oauth?client_id=…`, redirect carries `code` and `referer=<subdomain>.kommo.com`)
is meant for **public** integrations. A Hay-owned public integration needs:

- a Kommo **technical workspace** (requested from Kommo) to create the integration in;
- Kommo's **moderation** before it can be installed in accounts other than that workspace (before
  moderation the "button on site" flow only offers the workspace the integration was created in);
- a redirect URL on an SSL domain (`${API_URL}/oauth/callback`), optional "access revoked" webhook.

It would also need core support for an authorize URL on `www.kommo.com` with a token URL on the
**account subdomain** taken from the redirect's `referer` parameter (the SDK's `{shop}`-style token
URL templating reads a config field, not a callback parameter). Long-lived tokens avoid all of that.

Docs: <https://developers.kommo.com/docs/oauth-20>,
<https://developers.kommo.com/docs/authorization-public>,
<https://developers.kommo.com/docs/get-started-public>.

## Tools

One tool per support step, not per endpoint. Names are prefixed `kommo_`.

| Tool                    | Risk               | What it does                                                                                                 |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `kommo_find_contact`    | read, customerData | Email/phone → matching contacts (name, emails, phones, lead count), or `found: false`                        |
| `kommo_get_contact`     | read, customerData | Email/phone (staff: or id) → contact + leads with pipeline, stage, value, open/won/lost, summary             |
| `kommo_list_pipelines`  | read               | Live pipelines (main first) with their working stages, in order                                              |
| `kommo_create_lead`     | `other_write`      | Link or create the contact, create the lead (pipeline by name; stage and price from staff only), note        |
| `kommo_move_lead_stage` | `other_write`      | Staff only: lead by id, name or the only open one → stage by name (optionally another pipeline), won or lost |
| `kommo_add_note`        | `note`             | Common note on the contact, or on one of their leads                                                         |
| `kommo_create_task`     | `note`             | Follow-up (type 1) or meeting (type 2) with a deadline, assigned to the lead's or contact's responsible user |

### Who may do what

Core sends the verified customer with each call (`@hay/plugin-sdk/identity`).

- Reading a contact: staff, or the verified customer whose email or phone is on the contact. Others
  are refused before any request.
- Moving a lead (stage, pipeline, won, lost): staff only. Where a lead stands is the sales team's
  call; for a customer the agent records what they said with `kommo_add_note`. A lead a customer
  creates starts in its pipeline's first stage without a price.
- Leads, notes and tasks from anyone else: accepted, because they only add records for the team, but
  the answer is the same whether or not someone already has that email or phone (a contact is
  created when nobody does), no lead is reused, and their text starts with
  `[Unverified chat input]`. Naming one of the contact's leads (by name or `lead_id`) needs staff
  or the verified customer; a `lead_id` must belong to the contact.

Two contacts sharing an email (CRM duplicates): the first search match is used and the others are
listed; staff can pass `contact_id`.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next step, `BAD_INPUT` (with the valid pipelines, stages, task types, or Kommo's validation errors),
`PRECONDITION` (not verified, not theirs, lead already closed), `AUTH_FAILED` (expired or revoked
token), `SCOPE_MISSING` (403: no rights, or Kommo blocked the IP), `RATE_LIMITED`, `PROVIDER_DOWN`,
`OUTCOME_UNKNOWN` (a write that failed with a 5xx or timeout is never replayed).

Rate limit: 7 requests per second; 429 is retried for any method (not processed), 5xx and network
errors for GETs only. Repeatedly exceeding it gets the IP blocked (403). Pipelines and the account
currency are cached for five minutes.

Out of scope: deleting or merging records, companies, custom fields, tags, products, Kommo chats
(the Chats API is a channel integration), Salesbot, incoming-leads (unsorted) management.

## Endpoints

Checked against <https://developers.kommo.com/reference> (Dec 2026):

| Endpoint                                                                                    | Used by                       |
| ------------------------------------------------------------------------------------------- | ----------------------------- |
| `GET /api/v4/account`                                                                       | connection check, currency    |
| `GET /api/v4/contacts?query=&with=leads`, `GET /api/v4/contacts/{id}`                       | contact lookups               |
| `POST /api/v4/contacts` (system fields `EMAIL` / `PHONE`, `enum_code` `WORK`)               | new contacts                  |
| `GET /api/v4/leads?filter[id][]=&with=contacts`, `GET /api/v4/leads/{id}`                   | a contact's leads, lead by id |
| `POST /api/v4/leads` (`_embedded.contacts[{id, is_main}]`), `PATCH /api/v4/leads/{id}`      | create, move                  |
| `GET /api/v4/leads/pipelines` (`_embedded.statuses`; won = 142, lost = 143)                 | pipelines and stages          |
| `POST /api/v4/{leads,contacts}/notes` (`note_type: common`, `params.text`)                  | notes                         |
| `POST /api/v4/tasks` (`task_type_id` 1 follow-up / 2 meeting, `complete_till` Unix seconds) | tasks                         |

Kommo answers a list that matches nothing with `204 No Content`; the client reads it as empty.

## Build & test

```bash
npm run build --workspace=plugins/core/kommo   # tsc for src/
npm test      --workspace=plugins/core/kommo   # vitest: mocked-fetch tool tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time. `mcp/node_modules` is
gitignored.

## Assumptions to verify against a live account

There was no Kommo account to test a successful call; everything is from the API reference.

- `query` search and phone formats (`TODO(verify)` in `mcp/lib/kommo.js`): the tool searches as
  typed, then as digits, then by the last 8 digits, and keeps only numbers whose last 8 digits match.
- `field_code: "EMAIL"` on contacts: the reference shows `PHONE` in responses and documents the
  EMAIL enum codes (WORK / PRIV / OTHER), but no example with `field_code: "EMAIL"`.
- `POST /api/v4/leads` returns the new ids under `_embedded.leads` (the reference says it "returns a
  collection of created leads" without an example).
- `GET /api/v4/leads/{id}` for a missing lead: the client treats both 204 and 404 as not found.
