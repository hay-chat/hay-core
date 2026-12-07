# Zoho CRM plugin

Connects a Zoho CRM account so the support agent can recognise who it is talking to (contact or
lead, company, deals), keep their details up to date, turn a sales question into a lead, open or
move a deal, write notes and create follow-up tasks for the team. It talks to the Zoho CRM REST
API v8 (`{api_domain}/crm/v8`) through the bundled MCP server in `mcp/`.

Docs used (all under <https://www.zoho.com/crm/developer/docs/api/v8/>): `auth-request.html`,
`access-refresh.html`, `multi-dc.html`, `scopes.html`, `search-records.html`, `get-records.html`,
`get-related-records.html`, `insert-records.html`, `create-notes.html`, `field-meta.html`,
`get-org-data.html`.

## How it connects

OAuth2 with Hay.chat's own Zoho app. Core runs the flow and refreshes the 1-hour access token.

1. In the Zoho API Console (<https://api-console.zoho.com>) create a **Server-based Application**.
   Redirect URI: Hay.chat's OAuth callback, `${API_URL}/oauth/callback`.
2. In the client's **Settings**, enable **Multi-DC** so accounts in every data center can connect.
3. Set `ZOHO_CRM_CLIENT_ID` and `ZOHO_CRM_CLIENT_SECRET` on the Hay.chat server.

The authorize URL is `https://accounts.zoho.com/oauth/v2/auth` with `access_type=offline` (refresh
token) and `prompt=consent` (a refresh token again on reconnect), scopes comma-separated
(`src/connection.ts`). The token response's `api_domain` (e.g. `https://www.zohoapis.eu`) is kept
by core in the connection's credentials; the plugin sends API calls only there, and only when it
is one of the known Zoho API hosts (`API_HOSTS`, also `network.egress`).

**Every data center connects.** Zoho sends a user of another data center back with `location` and
`accounts-server` (e.g. `https://accounts.zoho.eu`) on the callback, and the code exchange and
every refresh must go to that accounts server. The plugin declares
`tokenHostFromCallbackParam: "accounts-server"`: core replaces the origin of `tokenUrl` with that
value (path `/oauth/v2/token` kept), stores it with the connection and refreshes there. Core only
accepts an accounts server listed in `oauthHosts` (`package.json`); for any other value the
connection fails and nothing is sent. A callback without `accounts-server` uses
`accounts.zoho.com`. Adding a data center means adding its accounts server to `oauthHosts` and its
API host to `API_HOSTS`, `network.egress` and `credentials[].hosts`.

Access tokens last 1 hour. `startLocalStdio` gets `env` as a function, read before every call, so
the MCP server restarts with the fresh token after core refreshes it (same as Olist ERP).

### Settings

| Field             | Default | Meaning                                                                        |
| ----------------- | ------- | ------------------------------------------------------------------------------ |
| `clientId`        | env     | Server only, `ZOHO_CRM_CLIENT_ID`                                              |
| `clientSecret`    | env     | Server only, encrypted, `ZOHO_CRM_CLIENT_SECRET`                               |
| `leadSource`      | —       | Lead Source on leads created from chat (must exist in the merchant's picklist) |
| `defaultPipeline` | —       | Advanced. Pipeline for new deals, for accounts with pipelines enabled          |

## Tools

| Tool                           | Risk                    | What it does                                                                                    |
| ------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------------- |
| `zoho_crm_get_customer`        | read (customer data)    | Contact (else lead) by email/phone: details, company, deals (open first), optional last 3 notes |
| `zoho_crm_update_contact`      | write `customer_update` | Changes the verified customer's own name, email, phone, mobile, job title, company, address     |
| `zoho_crm_create_lead`         | write `other_write`     | New lead from chat; an existing contact/lead gets the request as a note instead (no duplicates) |
| `zoho_crm_find_or_create_deal` | write `other_write`     | Reuses the contact's open deal with that name or creates one (stage/amount from staff only)     |
| `zoho_crm_update_deal_stage`   | write `other_write`     | Staff only: moves the deal (by name, or the only open one) to a leniently matched stage         |
| `zoho_crm_add_note`            | write `note`            | Note on the contact/lead, or on one of their deals                                              |
| `zoho_crm_create_task`         | write `note`            | Follow-up task (due date in the CRM's time zone) on the contact/lead, optionally the deal       |

Access (`mcp/lib/access.js`, `@hay/plugin-sdk/identity`): reading and changing a record and opening
a deal needs staff or the verified customer whose email/phone is on the record; a customer's deal
starts in the first open stage without an amount. Moving a deal is staff only. Leads, notes and
tasks only add records, so any visitor may create them. For a "blind" caller (neither staff nor the
verified customer with that email/phone) the answer is the same whether or not a record exists (a
lead is created to carry a note or task when none does), naming a deal is refused before any
request, and what they wrote is labelled `[Unverified chat input …]`. Deals belong to contacts: a customer who is still
a lead is converted by the team. Out of scope on purpose: deleting anything, converting leads,
quotes, invoices, emails, campaigns.

Rate limits: Zoho counts API credits per day and concurrent calls; 429 is retried for any method
(with `Retry-After`), 5xx and network errors for GETs only; a failed write answers
`OUTCOME_UNKNOWN`.

Unverified against a live account (marked `TODO(verify)` where it matters): the Multi-DC callback
(`accounts-server` as a full `https://` origin, per `multi-dc.html`) with a non-US account; how the
`phone` search
normalises formatting (the tool tries the number as typed and as digits, then checks the match
itself); `prompt=consent`; the `www.zohoapis.sa` host (from Zoho's accounts-server list, the API
host follows the same pattern). The UK data center is not listed because its hosts could not be
verified.

## Development

```bash
# from the repo root
npm run build --workspace=plugins/core/zoho-crm
npm run test  --workspace=plugins/core/zoho-crm
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod`, native `fetch`); its
dependencies are installed with `npm install --ignore-scripts` inside `mcp/` (the runtime does not
install them; see the build-plugin skill's "mcp/ dependency gap").
