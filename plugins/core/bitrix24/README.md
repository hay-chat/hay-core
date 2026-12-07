# Bitrix24 plugin

Connects a Bitrix24 portal to Hay so the agent can recognise the customer in the CRM, capture new
prospects as leads, keep contact details current, open and move deals, and leave comments and
follow-ups for the team. Works with Bitrix24 cloud on any domain (`.com`, `.com.br`, `.eu`, `.de`,
…) and with self-hosted ("box") installs.

## How it connects

One setting: **Inbound webhook URL**, created in Bitrix24 under Developer resources → Other →
Inbound webhook with the **CRM (`crm`)** permission, e.g.
`https://yourcompany.bitrix24.com.br/rest/1/abc123xyz/`
([docs](https://apidocs.bitrix24.com/local-integrations/local-webhooks.html)).

- The URL carries the portal host, the id of the employee it acts as, and a **secret code**. It is an
  `encrypted` config field (the `apiKey` auth method's field), pulled by the worker as a credential,
  never logged, and redacted (`src/webhook.ts`, `mcp/lib/client.js` `redact()`) from every error,
  log line and tool result. Tests assert the code never leaks.
- Only `https://` URLs are accepted. A pasted method suffix (`…/profile.json`) or REST 3.0 `/api/`
  segment is stripped; a sub-folder before `/rest` (self-hosted) is kept.
- **Egress** is `{ "fromConfig": "webhookUrl" }`: the worker may reach only the host in the
  customer's own webhook URL, so per-portal domains and self-hosted hosts need no wildcard list.
  (Core resolves `fromConfig` from the auth state, where this field is stored.) Self-hosted portals
  addressed by IP are refused by the egress policy; they need a host name.
- On save Hay calls `crm.category.list` (needs the `crm` scope and read access to deals) and explains
  a wrong/expired webhook, a missing CRM permission, or an employee without deal access.
- Every call is `POST <webhook>/<method>` with a JSON body, using the classic REST methods: they run
  on cloud and self-hosted portals alongside REST 3.0
  ([overview](https://apidocs.bitrix24.com/api-reference/rest-v3.html)).

What the agent does is done **as the webhook's employee**: their CRM permissions apply, comments
are authored by them and follow-ups are assigned to them. Use a dedicated CRM user if you want the
agent's actions to stand out.

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `bitrix24_find_customer` | read, customerData | Email/phone → contacts (`crm.duplicate.findbycomm` + `crm.contact.get`), their open deals with stage names, and leads |
| `bitrix24_update_contact` | customer_update | Name, job title, add/remove an email or phone (multifield `ID` + `DELETE: "Y"`) |
| `bitrix24_create_lead` | other_write | New lead from the chat; an open lead for the same email/phone gets the message as a comment instead; links the one matching contact |
| `bitrix24_find_or_create_deal` | other_write | Reuses the contact's open deal in the pipeline (by title, or the only one), else `crm.item.add` with `contactIds` (amount from staff only) |
| `bitrix24_move_deal_stage` | other_write | Staff only: stage by name within the deal's own pipeline, including won/lost and reopening |
| `bitrix24_list_pipeline_stages` | read | Pipelines (`crm.category.list`) with stages (`crm.status.list` `DEAL_STAGE[_<id>]`) |
| `bitrix24_add_comment` | note | `crm.timeline.comment.add` on the contact, else the newest open lead, or a deal by id |
| `bitrix24_schedule_follow_up` | note | `crm.activity.todo.add` with a deadline (date or date+time, default tomorrow 10:00) and reminders |

Access rules (`mcp/lib/access.js`): reading a contact, changing it, and opening a deal for it need
staff or the verified customer whose email/phone is on the record; a customer's deal gets no amount.
Moving a deal (any stage) is staff only. Leads, comments and follow-ups for the person the customer
named can be added by anyone (they only add records for the team). For a "blind" caller (neither
staff nor the verified customer with that email/phone) the answer is the same whether a contact, an
open lead or nobody has it (a lead is created to hold a comment or follow-up when nobody does; with
several matching contacts the first is used and no ids are listed), and their text is labelled
`[Unverified chat input …]`. A deal targeted by id needs access to it.

Errors are `ToolError`s: `AUTH_FAILED` (webhook rejected), `SCOPE_MISSING` (no CRM permission /
access denied), `NOT_FOUND`, `RATE_LIMITED` (`OPERATION_TIME_LIMIT`; `QUERY_LIMIT_EXCEEDED` is
retried since the method never ran), `PROVIDER_DOWN` for reads, `OUTCOME_UNKNOWN` for writes that
failed server-side (never replayed). Limits: [apidocs.bitrix24.com/limits.html](https://apidocs.bitrix24.com/limits.html).

## Build & test

```bash
npm run build --workspace=plugins/core/bitrix24   # tsc for src/
npm test      --workspace=plugins/core/bitrix24   # vitest: mocked-fetch tool tests, webhook parsing/redaction, stdio list-tools
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only); `scripts/build-plugins.sh`
runs `npm install` inside it at build time.

## Assumptions to verify against a live portal

- Deals of a contact are listed with `crm.item.list` filtered on `contactId` (the primary contact).
  Deals where the customer is only a secondary contact are not listed; filtering on `contactIds`
  is not documented.
- Stage ids of non-default pipelines (e.g. `C3:NEW`) are taken from `crm.status.list`, never built.

## Follow-ups

- OAuth 2.0 Bitrix24 Market app (multi-portal, no copied secret) instead of the inbound webhook.
- Move to REST 3.0 (`/rest/api/…`) for contacts, leads and deals once it covers duplicates, timeline
  and activities, and is confirmed on self-hosted portals.
