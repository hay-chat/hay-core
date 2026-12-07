# PayPal (Hay.chat plugin)

PayPal payments on the shared `payment_provider` contract
(`packages/plugin-sdk/payment-provider/README.md`), plus payer-email lookup,
dispute status and invoices. Archetype A: a local stdio MCP server in `mcp/`
wraps the PayPal REST API.

## Connect

Each business creates a **REST API app** in its own PayPal developer dashboard
(developer.paypal.com → Apps & Credentials, Live or Sandbox tab) and pastes the
app's client ID and secret. The MCP server exchanges them for an access token
(OAuth 2.0 client credentials, `POST /v1/oauth2/token`, Basic auth), caches it
until a minute before `expires_in`, and fetches a new one once on a 401.

- Live: `https://api-m.paypal.com`. Sandbox: `https://api-m.sandbox.paypal.com`
  (turn on **Sandbox app**).
- The app needs these features (app settings → Features): **Transaction search**
  (lookup by order number / email), **Invoicing** (send invoice), **Customer disputes**
  (dispute status). Without one, the matching tool answers `SCOPE_MISSING` with
  what to turn on. Accept payments / refunds are on by default.
- No Hay.chat server env vars: the credentials are the merchant's own.

Why not "Connect with PayPal" (OAuth on Hay.chat's app)? Acting on other
merchants' accounts through one platform app (Partner Referrals, `PayPal-Auth-Assertion`)
needs PayPal partner approval; the Transaction Search spec says the same for
third-party access. Until Hay.chat has it, each merchant uses a first-party app.
This deviates from the payment_provider rule "OAuth wherever the provider offers
it" for that reason.

### Why not PayPal's hosted MCP server

PayPal hosts an MCP server (`https://mcp.paypal.com`, sandbox
`https://mcp.sandbox.paypal.com`, `/sse` and `/http`;
https://developer.paypal.com/tools/mcp-server/). It was evaluated for archetype B
(like `stripe`) and rejected:

- **Tools are API mirrors that miss the support steps.** `list_transaction` takes
  only a date range (no payer email or order number), `get_order` needs the
  PayPal id, `create_refund` takes a capture id and an amount with no bound,
  no idempotency key and no dispute check. The payment_provider contract needs
  identity-gated link resend, bounded and idempotent refunds and honest pending
  status, which only a local server can enforce.
  Catalogue: https://developer.paypal.com/ai-tools/agent-tools
- **Irreversible writes with no off switch.** It also exposes `accept_dispute_claim`,
  `cancel_sent_invoice`, subscription cancel/update, `pay_order` and shipment
  tracking writes; Hay.chat could only hold them all for approval.
- **Auth is built for desktop clients.** The documented flow is `mcp-remote`
  opening a PayPal login in the user's browser. The server does publish OAuth
  metadata with dynamic client registration and PKCE
  (`/.well-known/oauth-authorization-server`: `/authorize`, `/token`, `/register`),
  so a per-merchant hosted connection is technically possible, but PayPal does not
  document it for third-party SaaS clients, which scopes the tokens get, or
  production terms for it. Revisit if PayPal documents that.

## Tools

| Tool                    | Risk                                    | What it does                                                                                                                                                                       |
| ----------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paypal_get_payment`    | read                                    | One payment (capture id = receipt Transaction ID, or PayPal order id) in the contract shape, refunds from the order, open disputes. Never returns a payment link.                    |
| `paypal_find_payments`  | read                                    | By ids, by store order number (Transaction Search `invoice_id` / `custom_field`, also `WC-<n>`, `#<n>`), or by payer email (staff or the verified customer's own email only). 90 days. |
| `paypal_resend_payment` | read                                    | Approve link of an unpaid PayPal order, or the payer link of an unpaid invoice (`INV2-…`), only after the email/phone matches the payer / recipient.                                |
| `paypal_refund`         | refund (destructive, held for approval) | Full (empty body) or partial refund, bounded by what is still refundable, `PayPal-Request-Id` from `refundIdempotencyKey`, 10-minute duplicate guard, refused while a dispute is open. |
| `paypal_refund_status`  | read                                    | Refunds of a payment (`COMPLETED` → succeeded, `PENDING` → pending, `FAILED`/`CANCELLED` → failed), or one refund by id.                                                            |
| `paypal_get_dispute`    | read                                    | Dispute by id (`PP-D-…`) or all disputes on a payment: status, reason, stage, amount, due dates, outcome. Never writes to a dispute.                                               |
| `paypal_send_invoice`   | destructive (held for approval)         | Create + send an invoice (PayPal emails it) and return the payer link; with `reference`, an open invoice already sent to that email is reused (its link only for staff or the verified customer with that email). |

### Status mapping

Capture `COMPLETED` → paid (partially_refunded / refunded from the order's
refunds), `PARTIALLY_REFUNDED`, `REFUNDED`, `PENDING` → pending (in_dispute when
`status_details.reason` is `BUYER_COMPLAINT` / `CHARGEBACK`), `DECLINED`/`FAILED`
→ failed; an unresolved dispute makes it in_dispute. An order with no capture is
pending (authorized with a live authorization, cancelled when `VOIDED`).
Method: `card` for card / Apple Pay / Google Pay sources, else `other`.

A capture whose order cannot be read (older integrations) and is
`PARTIALLY_REFUNDED` has `refundsKnown: false`: it is not refunded here. Rows
found only through Transaction Search are lookup-only for the same reason.

### Limits

- Transaction Search: 31 days per request (searched in windows), up to 3 hours
  before a payment appears, 3 years of history, first 500 rows per window.
- Invoice create has no idempotency header in the spec; `reference` + search is
  the duplicate guard. A failed send leaves a named draft for the team.

## API references

- Auth: https://developer.paypal.com/api/rest/authentication/
- Payments v2 (captures, refunds): https://developer.paypal.com/docs/api/payments/v2/
- Orders v2: https://developer.paypal.com/docs/api/orders/v2/
- Transaction Search v1: https://developer.paypal.com/docs/api/transaction-search/v1/
- Disputes v1: https://developer.paypal.com/docs/api/customer-disputes/v1/
- Invoicing v2: https://developer.paypal.com/docs/api/invoicing/v2/
- OpenAPI specs used for field names: https://github.com/paypal/paypal-rest-api-specifications

## Develop

```bash
npm run build --workspace=plugins/core/paypal
npm run test --workspace=plugins/core/paypal   # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`
(`@modelcontextprotocol/sdk`, `zod`, `@hay/plugin-sdk`); install its deps with
`npm install` inside `mcp/`, as for the other bundled-MCP plugins.
