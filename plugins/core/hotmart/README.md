# Hotmart plugin

Connects a Hotmart producer account (courses, memberships, ebooks) to the Hay agent. Archetype A:
a local stdio MCP server (`mcp/`) over the Hotmart REST API. Customer docs:
`docs/user-guide/integrations/hotmart.md` (hay-docs).

## Auth

OAuth2 **client credentials** with the producer's own developer credential (Hotmart → Tools →
Developer Credentials → Create credential): `client_id`, `client_secret` and a `Basic` token. No
redirect flow and no Hay-wide app, so there are no server env vars: the three values are config
fields (`clientSecret` and `basicToken` encrypted) and the MCP server exchanges them for a bearer
token (`POST https://api-sec-vlc.hotmart.com/security/oauth/token?grant_type=client_credentials&client_id=…&client_secret=…`
with `Authorization: Basic …`), caches it (`expires_in` ≈ 48 h) and fetches a new one on 401.
`sandbox` (advanced) switches the API host to `https://sandbox.hotmart.com` for Sandbox credentials.

- https://developers.hotmart.com/docs/en/start/app-auth/
- https://developers.hotmart.com/docs/en/start/sandbox/
- https://developers.hotmart.com/docs/en/start/rate-limit/ (500 calls/min, 429)
- https://developers.hotmart.com/docs/en/start/http-response-codes/

## Tools

| Tool | Risk | Endpoints |
| --- | --- | --- |
| `hotmart_find_purchases` | read, customerData | `GET /payments/api/v1/sales/history?buyer_email=&transaction_status=` (once per status) |
| `hotmart_get_purchase` | read (record-gated) | `GET sales/history?transaction=`, `GET sales/users` (phone match), `GET subscriptions?transaction=` |
| `hotmart_send_boleto` | other_write | `PUT /payments/api/v1/sales/:transaction/billet` |
| `hotmart_request_refund` | refund | `PUT /payments/api/v1/sales/:transaction/refund` |
| `hotmart_get_subscriptions` | read, customerData | `GET /payments/api/v1/subscriptions?subscriber_email=`, `GET subscriptions/:code/purchases` |
| `hotmart_cancel_subscription` | cancel | `POST /payments/api/v1/subscriptions/:subscriber_code/cancel` |
| `hotmart_reactivate_subscription` | destructive | `POST /payments/api/v1/subscriptions/:subscriber_code/reactivate` |
| `hotmart_get_course_access` | read, customerData | `GET /club/api/v1/users?subdomain=&email=`, `GET /club/api/v1/users/:id/lessons` |

Endpoint docs: `https://developers.hotmart.com/docs/en/v1/sales/{sales-history,sales-users,sales-billet,sales-refund}/`,
`…/v1/subscription/{get-subscribers,get-subscription-purchases,cancel-subscription,reactivate-subscription}/`,
`…/v1/club/{get-users-club,get-lessons-club}/`.

Notes from the docs that shape the code:

- Sales history without a `transaction`/`transaction_status` filter returns only APPROVED and COMPLETE, so a
  by-email search asks once per status (17 calls, 4 in flight).
- Subscriptions default `accession_date` to the last 30 days, so every query passes an explicit start
  date (2011-01-01) — sales queries too.
- Refunds are whole-transaction only, within `warranty_expire_date`; each documented refusal
  (`refund_request_time_exceeded`, `expired_confirmation_time`, `trial_not_refunded`, `sepa_direct_debit`,
  `bacs_refund`, `invalid_status`, `refund_request_already_exists`, `transaction_refunded`,
  `access_forbidden`) maps to a coded ToolError or an "already requested" result.
- Reactivation emails the subscriber a link valid 3 days; nothing restarts until they accept.
- Club endpoints need the course subdomain, which the API cannot list: config `clubSubdomains`.
- The Pix code is not exposed by the API.

## Identity

By-email lookups run only for the verified customer (or staff in the playground). One-record tools
(transaction / subscriber code) also accept an unverified shopper who gives the email or phone on the
record. See `mcp/lib/access.js`.

## Build & test

```bash
npm run build --workspace=plugins/core/hotmart
npm run test  --workspace=plugins/core/hotmart
cd plugins/core/hotmart/mcp && npm install --ignore-scripts   # MCP deps (gitignored node_modules)
```

The `mcp/` server needs its dependencies installed at deploy time (see the build-plugin skill's
"mcp/ dependency gap"); `mcp/node_modules` is not committed.
