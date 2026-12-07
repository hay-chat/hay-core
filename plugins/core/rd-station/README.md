# RD Station plugin

Connects [RD Station](https://www.rdstation.com) Marketing and RD Station CRM to Hay so the agent
can look a customer up, capture a lead from the chat, keep the contact's fields and tags current,
open a deal, and leave the sales team a note or a follow-up task. Each product is optional: the MCP
server registers only the tools of the products that are connected.

Out of scope: email campaigns, segment management, deleting contacts or deals, marking deals won or
lost, and webhooks.

## How it connects

RD Station gives each product its own app, credentials and tokens ("as credenciais de autenticação
dão acesso a apenas um produto"), and a Hay plugin holds one OAuth connection. So:

- **RD Station Marketing**: OAuth2 through Hay.chat's RD Station Marketing app (setup step
  **Connect RD Station Marketing**). Authorize at `https://api.rd.services/auth/dialog`, code
  exchange `POST https://api.rd.services/auth/token` with a JSON body (`tokenRequestFormat: "json"`).
  Access tokens last 24 h; the refresh token does not expire. Core stores and refreshes the tokens.
  No scopes: the app gets the permissions of the user who approved it.
- **RD Station CRM**: the user's API token (CRM → profile → **Token da instância**), stored
  encrypted and sent as the `?token=` query parameter of CRM API v1
  (`https://crm.rdstation.com/api/v1`). Deals, notes and tasks are created as this user.

Why CRM v1 and not v2: CRM API v2 (`https://api.rd.services/crm/v2`) is OAuth-only, with a
separate app, authorize URL (`accounts.rdstation.com/oauth/authorize`), 2 h access tokens and
refresh tokens that die after 14 days idle. That needs a second OAuth connection on the same
plugin, which the SDK does not offer. v1 is still documented with no deprecation notice. Moving to
v2 is a follow-up once multi-connection auth exists.

On save Hay checks each product that has credentials: `GET /platform/contacts/fields` (Marketing)
and `GET /token/check` (CRM).

Settings: **Conversion name** (the `conversion_identifier` chat leads get, default `hay-chat`) and
**CRM sales pipeline** (the pipeline new deals go to; empty = default pipeline; deals start in its
first stage).

### Server setup for RD Station Marketing OAuth

Create one app for the whole Hay server in RD Station's App Store publisher area
(https://appstore.rdstation.com/pt-BR/publisher), with the callback URL `${API_URL}/oauth/callback`.
Changes to an app can take up to an hour to apply. Then set:

| Variable                             | Value                                                |
| ------------------------------------ | ---------------------------------------------------- |
| `RD_STATION_MARKETING_CLIENT_ID`     | The app's client ID. Unset = only the CRM works.     |
| `RD_STATION_MARKETING_CLIENT_SECRET` | The app's client secret.                             |

The CRM needs no server setup.

## Tools

One tool per support step, not per endpoint. Names are prefixed `rdstation_`.

| Tool                          | Risk                | What it does                                                                                                                                                                                                                    |
| ----------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rdstation_find_contact`      | read, customer data | Email or phone → Marketing profile, tags, lifecycle stage, latest conversions and labelled custom fields, plus the CRM contact and up to 5 deals (open first) with pipeline, stage, owner and status. Either product may fail alone. |
| `rdstation_record_conversion` | `customer_update`   | Records a conversion (create-or-update lead) with name, company, phone, tags, custom fields and marketing consent. Open to unverified visitors (lead capture), restricted for them: see below.                                   |
| `rdstation_save_contact`      | `customer_update`   | Creates or updates the customer's Marketing contact (name, job title, company, phone, city, state, country, website, custom fields by label). Never touches tags.                                                                |
| `rdstation_tag_contact`       | `customer_update`   | Adds and/or removes tags. Add-only uses `POST …/tag`; removal reads the contact and PATCHes the merged list.                                                                                                                     |
| `rdstation_crm_create_deal`   | `customer_update`   | Opens a deal in the configured or named pipeline and stage, creating the contact or linking the existing one, with an optional first note. Returns the open deal with the same name instead of duplicating it.                  |
| `rdstation_crm_add_note`      | `note`              | Adds a note to the customer's one open deal (or a deal id). Staff, or the verified customer on their own deal only.                                                                                                             |
| `rdstation_crm_create_task`   | `note`              | Creates a call/email/meeting/task/lunch/visit/WhatsApp task on the deal with date and time (Brasília), assigned to the deal owner, else the token's user.                                                                       |

Access rules (`mcp/lib/access.js`, `@hay/plugin-sdk/identity`): reads and changes to an existing
contact run only for a verified customer and only on their own email/phone; staff can act on any
contact. `rdstation_record_conversion` and `rdstation_crm_create_deal` accept what the visitor
typed, because capturing a new lead is their purpose, with limits for a caller who is not staff or
the verified customer with that email/phone:

- Conversion: only the merchant's conversion name (setting, default `hay-chat`); `tags`,
  `custom_fields` and `conversion` are ignored (listed in `ignored`); profile fields (name,
  company, job title, city…) are sent only when no Marketing contact has that email/phone, so an
  existing contact is never rewritten. Consent (`legal_bases`) is recorded only when the caller is
  the verified customer with that email/phone, never on staff's or the model's word.
- CRM deal: one answer whether or not a contact or deal existed, with no deal ids or names. A
  matching open deal is not duplicated; the note goes on it.
- CRM notes and tasks: only for staff or the verified customer on the deal (a `deal_id` is checked
  with `GET /deals/{id}/contacts`). Anyone else gets one `PRECONDITION` refusal before any request,
  the same whether or not a contact or deal exists, pointing to `rdstation_crm_create_deal` (the
  hand-off for unverified visitors). A verified customer naming someone else's email or deal gets
  that same refusal, also for an unknown deal id.

Linking a new CRM deal to an existing contact: `POST /deals` cannot reference an existing contact
(its `contacts` items carry no id and create new people), so the plugin reads the contact
(`GET /contacts/{id}`) and writes the whole record back with the new deal in `deal_ids`.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next tool to try, `BAD_INPUT` (relays RD Station's validation messages), `PRECONDITION` (customer not
verified), `AUTH_FAILED`, `SCOPE_MISSING`, `RATE_LIMITED`, `PROVIDER_DOWN`, and `OUTCOME_UNKNOWN`
when a write failed in a way that may still have saved it (writes are never retried except on 429).

### Limits

- Marketing: 120 requests per minute per account (500 on Advanced). Per contact per day: 24
  updates, 24 tag changes, 24 funnel reads, 120 events. `RATE_LIMITED` messages say so.
- CRM v1: 120 requests per minute.

## Build & test

```bash
npm run build --workspace=plugins/core/rd-station   # tsc for src/
npm test      --workspace=plugins/core/rd-station   # vitest: mocked-fetch unit tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Known gap: token refresh and the MCP process

The Marketing access token reaches the MCP server as an env var at spawn. Core refreshes the token,
but the stdio server is not restarted when it does, and a worker can live up to 20 h, so with a
24 h token a long-lived server can end up holding an expired token (tools then answer
`AUTH_FAILED` until the worker restarts). Fixing this needs an SDK change: restart local stdio MCP
servers on credential refresh, or let them read the current credentials.

## Assumptions to verify against a live account

Checked against developers.rdstation.com; there were no credentials to test a successful call.

- Refresh: the docs show `POST /auth/token` with a JSON `{client_id, client_secret, refresh_token}`;
  core refreshes with a form-encoded `grant_type=refresh_token`. Third-party integrations do the
  same successfully, but RD Station does not document it.
- The `phone` contact identifier takes E.164 (`+5511…`), as in the docs' examples.
- Conversion `tags` add to the contact's tags rather than replacing them.
- CRM v1: whether the `phone` filter on `GET /contacts` is exact or partial (results are filtered
  again locally); whether `PUT /contacts/{id}` merges or replaces omitted fields (the plugin sends
  back every writable field it read, plus the full `deal_ids` list); whether `user_id` is required on
  `POST /activities` (it is sent); and that `GET /deal_stages` without a pipeline returns the
  default pipeline's stages.

Docs used:

- https://developers.rdstation.com/reference/autenticação
- https://developers.rdstation.com/reference/gerar-code
- https://developers.rdstation.com/reference/atualizar-access-token
- https://developers.rdstation.com/reference/criar-aplicativo-appstore
- https://developers.rdstation.com/reference/patch_platform-contacts-identifier-value
- https://developers.rdstation.com/reference/post_platform-contacts-identifier-value-tag
- https://developers.rdstation.com/reference/get_platform-contacts-fields
- https://developers.rdstation.com/reference/evento-de-conversão-padrão
- https://developers.rdstation.com/reference/limite-de-requisicoes-da-api
- https://developers.rdstation.com/reference/crm-v1-introducao-e-requisitos
- https://developers.rdstation.com/reference/crm-v1-list-contacts
- https://developers.rdstation.com/reference/crm-v1-update-contact
- https://developers.rdstation.com/reference/crm-v1-get-deal
- https://developers.rdstation.com/reference/crm-v1-create-deal
- https://developers.rdstation.com/reference/crm-v1-deal-pipelines
- https://developers.rdstation.com/reference/crm-v1-deal-stages
- https://developers.rdstation.com/reference/crm-v1-create-activity
- https://developers.rdstation.com/reference/crm-v1-create-task
- https://developers.rdstation.com/reference/crm-v1-limite-de-requisicoes-da-api
- https://developers.rdstation.com/reference/crm-v2-autenticacao
