# Pipedrive plugin

Connects a [Pipedrive](https://www.pipedrive.com) CRM account to Hay so the support agent can
recognise who it is talking to (contact, organization, deals, leads, next activities), keep the
contact up to date, open or move a deal, log a note, schedule a follow-up for the sales team, and
turn a sales question in the chat into a lead.

Archetype A: a local MCP server in `mcp/` over the Pipedrive REST API, v2 where it exists (persons,
organizations, deals, pipelines, stages, activities) and v1 where it does not yet (notes, leads,
activity types, `users/me`).

## Why not Pipedrive's hosted MCP server

Pipedrive hosts an MCP server (`https://mcp.pipedrive.ai/mcp`, launched June 2026, OAuth through
`oauth.pipedrive.com` with dynamic client registration; checked via its
`/.well-known/oauth-protected-resource` metadata). It is not used because:

- its tool list is not published, so the tools cannot be given Hay risk classes up front;
- it cannot limit person lookups to the verified customer in the conversation, which a
  customer-facing agent needs (every CRM contact would be one prompt away);
- usage counts against plan-based AI token limits in Pipedrive.

## How it connects

Two connection modes, chosen with **Connection mode**:

- **Connect with Pipedrive** (OAuth, the default when the server has the app): the merchant clicks
  Connect and approves Hay.chat. Core runs the flow against `https://oauth.pipedrive.com`
  (client credentials in the body, which Pipedrive accepts), stores the tokens and refreshes the
  access token (60 minutes; refresh token valid 60 days from last use). The token response's
  `api_domain` (`https://<company>.pipedrive.com`) is kept in the connection's credentials; every
  API call goes there, and the egress rule `{ fromConfig: "api_domain", suffix: ".pipedrive.com" }`
  allows exactly that host.
- **API token**: the merchant pastes their personal API token (account name → Company settings →
  Personal preferences → API) and company domain (`acme` for `acme.pipedrive.com`). Sent as the
  `x-api-token` header. The agent acts as that user.

On save Hay calls `GET /api/v1/users/me` on the company domain to check the credentials.

### Server setup for OAuth

Create a private app in the Pipedrive Developer Hub (needs a Pipedrive developer sandbox account).
Callback URL: `${API_URL}/oauth/callback`. Scopes (set on the app, not in the authorize URL):

| Scope             | Used for                                                       |
| ----------------- | -------------------------------------------------------------- |
| `base`            | `users/me` connection check (always on)                        |
| `contacts:full`   | read, create and update persons and organizations; their notes |
| `deals:full`      | read, create and update deals; pipelines and stages; notes     |
| `leads:full`      | read and create leads                                          |
| `activities:full` | read and create activities; activity types                     |
| `search:read`     | `persons/search`, `organizations/search`                       |

Then set:

| Variable                  | Value                                                 |
| ------------------------- | ----------------------------------------------------- |
| `PIPEDRIVE_CLIENT_ID`     | The app's Client ID. Unset = only the API-token mode. |
| `PIPEDRIVE_CLIENT_SECRET` | The app's Client secret.                              |

A public Marketplace listing needs Pipedrive's app review; a private (unlisted) app works with an
install link without it.

## Tools

One tool per support step, not per endpoint. Names are prefixed `pipedrive_`.

| Tool                            | Risk               | What it does                                                                                                                              |
| ------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `pipedrive_get_contact`         | read, customerData | Email/phone → person, organization, deals (stage, pipeline, value), open leads, upcoming activities, last 3 notes (staff only), summary   |
| `pipedrive_save_contact`        | `customer_update`  | Create the person (with organization), or add a name, email, phone or company to the existing one (existing values are kept)              |
| `pipedrive_find_or_create_deal` | `other_write`      | Reuse the customer's open deal with a matching title, or create one (stage and value: staff only; customers get the first stage, no value) |
| `pipedrive_move_deal_stage`     | `other_write`      | Staff only: move the deal (by id, title or the only open one) to a stage by name, or mark it won / lost                                   |
| `pipedrive_add_note`            | `note`             | Note on the contact, optionally on their deal or lead                                                                                     |
| `pipedrive_schedule_follow_up`  | `note`             | Call / email / meeting / task with due date and time (read in a given IANA time zone, sent as UTC), assigned to the deal or contact owner |
| `pipedrive_create_lead`         | `other_write`      | Link or create the contact (and organization), create the lead or reuse their open lead with the same title, attach the chat summary      |

### Who may do what

Core sends the verified customer with each call (`@hay/plugin-sdk/identity`).

- Reading a contact and changing its details: staff, or the verified customer whose email or phone
  is on the person. Others are refused before any request. Internal notes (`include_notes`) are
  returned to staff only.
- Deals: a verified customer may open their own deal, but it always starts in the pipeline's first
  stage and any value they name is dropped. Moving a deal (stage, won, lost) is staff only: those
  writes run without approval, so a customer must not be able to close or advance their own deal.
- Leads, notes, follow-ups and contact details from anyone else (not staff, not the verified
  customer with that email or phone): accepted, because they only add records for the team, but the
  answer is the same whether or not someone already has that email or phone (a contact is created
  when nobody does), never shows a stored lead title, and an existing contact is never changed (new
  details become a note). Notes, follow-ups and lead notes they write start with
  `[Unverified chat input: …]`. Naming one of the contact's deals needs verification.

Two people sharing an email (CRM duplicates): the first search match is used and the others are
listed as `otherMatches`; staff can pass `person_id`.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next step, `BAD_INPUT` (with the valid pipelines, stages or activity types), `PRECONDITION`
(not verified, not theirs, deal already closed), `AUTH_FAILED`, `SCOPE_MISSING`, `RATE_LIMITED`,
`PROVIDER_DOWN`, `OUTCOME_UNKNOWN` (a write that failed with a 5xx or timeout is never replayed).

Rate limits: a daily token budget per company (search costs 40, a list 20, a single get 2) and a
burst limit per 2 seconds (search: 10). 429 is retried for any method (not processed), 5xx and
network errors for GETs only. Pipedrive sends no `Retry-After`; `x-ratelimit-reset` is used.

Out of scope: deleting or merging records, products, emails, custom fields, converting leads to
deals, listing the whole pipeline.

## Build & test

```bash
npm run build --workspace=plugins/core/pipedrive   # tsc for src/
npm test      --workspace=plugins/core/pipedrive   # vitest: mocked-fetch tool tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Known gap: hourly OAuth tokens and the stdio server

The stdio server receives the access token in its environment when it starts. Pipedrive access
tokens last 60 minutes; core refreshes them when the worker pulls credentials, but the SDK does not
restart a stdio server with the new token. A worker that stays up longer than an hour can therefore
get `AUTH_FAILED` until it restarts (workers are stopped after about 5 idle minutes, so this mostly
affects busy accounts). Fix belongs in the SDK (restart or re-env stdio servers when the pulled
`auth` credential changes). API-token connections are not affected.

## Assumptions to verify against a live account

Checked against the official OpenAPI specs (developers.pipedrive.com/docs/api/v1/openapi.yaml and
openapi-v2.yaml) and pipedrive.readme.io; there was no account to test a successful call.

- Phone search: Pipedrive's matching of differently formatted numbers (`TODO(verify)` in
  `mcp/lib/pipedrive.js`). The tool searches as typed, then as digits, and keeps only numbers whose
  last 8 digits match.
- `PATCH /api/v2/persons/{id}` replaces the `emails` / `phones` arrays (the tool sends the existing
  entries plus the new one).
- Core stores the token response's `api_domain` in the credentials (`tokenResponseExtras`) and the
  egress `fromConfig` resolves it from there (`plugin-runner.service.ts` merges auth credentials
  into the egress config). Verified in code, not end to end.
- Core sends no `scope` parameter when `scopes` is omitted; Pipedrive takes scopes from the app.
