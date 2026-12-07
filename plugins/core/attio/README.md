# Attio plugin

Connects an [Attio](https://attio.com) CRM workspace to Hay so the support agent can recognise who
it is talking to (person, company, deals, lists), keep the contact up to date, find or create a
company by its domain, open or move a deal, log a note, create a follow-up task for the team, and
add a lead from the chat to a list (an inbound pipeline).

Archetype A: a local MCP server in `mcp/` over the Attio REST API v2 (`https://api.attio.com/v2`).

## Why not Attio's hosted MCP server

Attio hosts an MCP server (`https://mcp.attio.com/mcp`, OAuth per user; see
https://docs.attio.com/mcp/overview). It is not used because:

- its ~50 tools are generic (`search-records`, `upsert-record`, `get-email-content`,
  `semantic-search-call-recordings`, `query-particle-sql`…), so a customer-facing agent could read
  any record, email or call recording in the workspace; none of them can be limited to the
  verified customer in the conversation;
- the tool list changes as Attio adds tools, so it cannot be
  risk-classified up front;
- it authenticates a person through their own Attio login, not a workspace connection Hay.chat
  manages.

## How it connects

Two connection modes, chosen with **Connection mode**:

- **Connect with Attio** (OAuth, the default when the server has the app): a workspace admin clicks
  Connect and approves Hay.chat. Core runs the authorization-code flow against
  `https://app.attio.com/authorize` and `https://app.attio.com/oauth/token` (client credentials in
  the form body, as Attio documents). No `token_level` is sent, so the token is workspace-level,
  which only a workspace admin can grant. Attio documents no expiry or refresh token for it.
- **Access token**: the merchant creates an integration in Attio (Workspace settings → Developers),
  gives it the scopes below and pastes its access token.

Both are sent as `Authorization: Bearer`. On save Hay calls `GET /v2/self` and requires
`active: true`.

### Scopes

Set on the app at build.attio.com (OAuth) or on the access token:

| Scope                          | Used for                                                     |
| ------------------------------ | ------------------------------------------------------------ |
| `record_permission:read-write` | query, create, assert and update people, companies and deals |
| `object_configuration:read`    | required by every record, note and task endpoint; stages     |
| `list_configuration:read`      | list lists, their attributes and stages                      |
| `list_entry:read-write`        | add a record to a list; read a record's list entries         |
| `note:read-write`              | create notes                                                 |
| `task:read-write`              | create tasks                                                 |
| `user_management:read`         | required by the create-task endpoint (assignees)             |

### Server setup for OAuth

Create an app at https://build.attio.com, enable OAuth, add the redirect URI
`${API_URL}/oauth/callback` and the scopes above. Then set:

| Variable              | Value                                                    |
| --------------------- | -------------------------------------------------------- |
| `ATTIO_CLIENT_ID`     | The app's client ID. Unset = only the access-token mode. |
| `ATTIO_CLIENT_SECRET` | The app's client secret.                                 |

An unpublished app can be installed in up to 25 workspaces; beyond that it needs Attio's app
review and publication.

### Settings

- **Default owner** (`dealOwnerEmail`): workspace member who owns new deals (Attio requires a deal
  owner) and is assigned tasks when there is no deal. Empty: the member who connected Attio
  (`authorized_by_workspace_member_id` from `/v2/self`). An access token may have no such member;
  then deals cannot be created until this is set, and tasks are left unassigned.
- **Lead list** (`leadList`): the list `attio_add_to_list` uses when the agent names none.

## Tools

One tool per support step, not per endpoint. Names are prefixed `attio_`.

| Tool                           | Risk               | What it does                                                                                                                       |
| ------------------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `attio_get_contact`            | read, customerData | Email/phone → person, company, deals (stage, value; open first), lists they are on, summary                                        |
| `attio_save_contact`           | `customer_update`  | Create the person (assert by email) with company, or add a name, email, phone, job title or company (existing values are kept)     |
| `attio_find_or_create_company` | `other_write`      | Domain, URL or work email → the company, or a new one (assert by `domains`); free mail providers refused                           |
| `attio_find_or_create_deal`    | `other_write`      | Reuse the customer's open deal with a matching name, or create one (stage and value from staff only; else the first stage)         |
| `attio_move_deal_stage`        | `other_write`      | Staff only: move the deal (by id, name or the only open one) to a stage by name; "won"/"lost"/"ganho"/"perdido" understood         |
| `attio_add_note`               | `note`             | Plain-text note on the person, or on one of their deals                                                                            |
| `attio_create_task`            | `note`             | Task linked to the person (and deal), deadline read in an IANA time zone, assigned to the deal owner or default owner              |
| `attio_add_to_list`            | `other_write`      | Lead capture: find or create the person, add them (or their company, for a company list) to a list at an optional stage, plus note |

### Who may do what

Core sends the verified customer with each call (`@hay/plugin-sdk/identity`).

- Reading a person, changing their contact details and opening a deal: staff, or the verified
  customer whose email or phone is on the person. Others are refused before any request. A
  customer's deal always starts at the first stage and the value they name is not taken.
- Moving a deal (stage, won, lost) and moving an existing list entry to another stage: staff only.
  For a customer the agent records what they said with `attio_add_note`.
- Lead capture (`attio_add_to_list`, `attio_save_contact` for a new person, creating a company),
  notes and tasks: anyone, on the person with the email or phone they gave, because they only add
  records for the team. A caller who is neither staff nor the verified customer with that email or
  phone is "blind": the answer is the same whether or not someone already has that email or phone
  (anything that must be asked, such as the name or a phone's country, is asked before the
  lookup); when nobody does, a person is created with it; an existing person is never changed
  (`attio_save_contact` leaves a note with the details instead); and what they wrote is labelled
  "[Unverified chat input …]". Naming one of the person's deals needs staff or that verified
  customer.
- A company's details, and whether it was new, are shown only to staff or a verified customer with
  an email on that domain.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next step, `BAD_INPUT` (with the valid stages or lists), `PRECONDITION` (not verified, not theirs,
deal closed, Deals not activated, no owner), `AUTH_FAILED`, `SCOPE_MISSING`, `RATE_LIMITED`,
`PROVIDER_DOWN`, `OUTCOME_UNKNOWN` (a write that failed with a 5xx or timeout is never replayed).

Rate limits: 100 reads and 25 writes per second, plus score-based limits on the query endpoints.
429 carries `Retry-After` (an HTTP date) and was not processed, so it is retried for any method;
5xx and network errors are retried for reads only (GET and the POST `/query` endpoints).

Out of scope: deleting or merging records, emails and call recordings, custom objects, editing
custom attributes, completing tasks, browsing the whole pipeline.

## Build & test

```bash
npm run build --workspace=plugins/core/attio   # tsc for src/
npm test      --workspace=plugins/core/attio   # vitest: mocked-fetch tool tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

The stdio server gets its token through `env` when it starts. `src/connection.ts#mcpEnv` builds it
from the connection and config, so it can become a function once the SDK accepts one.

## Assumptions to verify against a live workspace

Checked against docs.attio.com (REST API reference and guides, Dec 2026); there was no workspace
to make a successful call.

- Phone lookup uses `phone_numbers.phone_number $ends_with <last 8 digits>`; the docs say the
  filter runs on the normalized number but do not show `$ends_with` on a phone number explicitly.
- Deal stages come back in board order from the statuses endpoint; "open" means a stage whose
  title does not say won / lost / closed (Attio statuses have no closed flag).
- `GET /v2/self` returns `authorized_by_workspace_member_id` for OAuth tokens (used as the
  default owner); for access tokens it may be null.
- Core does not send `token_level`, so tokens are workspace-level; the OAuth token response has
  no `expires_in` and no refresh token per the docs.
