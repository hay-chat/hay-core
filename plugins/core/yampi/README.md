# Yampi plugin

Connects a [Yampi](https://www.yampi.com.br) store (Brazilian checkout and store platform) so the
agent can find a customer's orders by number, email or CPF/CNPJ, explain Pix, boleto and card
payments, track deliveries, recover abandoned carts, cancel or re-address undispatched orders,
refund a card payment in full, and answer product and stock questions.

API docs: <https://docs.yampi.com.br/api-reference/introduction> (index: <https://docs.yampi.com.br/llms.txt>).

## How it connects

Yampi offers two mutually exclusive auth modes
([docs](https://docs.yampi.com.br/auth/auth-user-token)):

- **User-Token + User-Secret-Key** (used here): headers on every request, full access to the
  user's stores. The merchant copies them from **Perfil → Credenciais de API** in the Yampi admin.
  They don't expire, but Yampi renews them whenever that user's password changes (the agent then
  gets `AUTH_FAILED` and the merchant pastes the new pair).
- **OAuth 2.0 with PKCE** (10-minute access tokens, 30-day refresh tokens): only for apps published
  in the Yampi App Store via partners.yampi.com.br. Not used until Hay.chat has an App Store app.

Every path carries the store alias: `https://api.dooki.com.br/v2/{alias}/…`.

| Field           | Secret | Meaning                                                    |
| --------------- | ------ | ---------------------------------------------------------- |
| `storeAlias`    | no     | Store alias (e.g. `minha-loja`); a pasted URL is trimmed to its last segment |
| `userToken`     | yes    | `User-Token` header (the auth method's config field)       |
| `userSecretKey` | yes    | `User-Secret-Key` header                                   |

`onValidateAuth` calls `POST /v2/auth/me` (credentials; lists the user's store aliases, so a wrong
alias gets a message naming the right ones) and then `GET /v2/{alias}/orders?limit=1` (store
access). No server env vars are needed.

## Tools

One tool per support step, prefixed `yampi_`. Reads return projections, never raw API objects (no
customer tokens, login URLs, full CPFs or signed-in cart links). Every tool that opens one order
checks the shopper first (`@hay/plugin-sdk/identity`): staff, the verified customer it belongs to,
or a shopper whose email/phone matches the order.

| Tool                             | Risk             | What it does / precondition |
| -------------------------------- | ---------------- | --------------------------- |
| `yampi_find_customer`            | read (customer data) | Exact email or CPF/CNPJ via `/search/customers` (every hit checked exactly), 5 recent orders |
| `yampi_list_customer_orders`     | read (customer data) | Orders by `customer_document` (documented filter); without a document, `/search/orders?q=<email>` filtered to that exact email |
| `yampi_get_order`                | read             | By number (`/orders?number=`, exact match) or id. Status + history, items, totals, Pix/boleto/card payment, address, tracking code, `supportSummary` |
| `yampi_get_order_tracking`       | read             | Tracking code/link, estimated delivery, carrier events (`/orders/{id}/tracking`) |
| `yampi_get_payment_instructions` | read             | Unpaid order only: Pix code + expiry, or boleto link, barcode and due date; flags expired/overdue |
| `yampi_find_abandoned_carts`     | read (customer data) | `/checkout/carts?q=<email>` filtered to that exact email; items, totals, refused payment, `unauth_simulate_url` as the recovery link |
| `yampi_search_products`          | read             | Active products by keyword with SKUs, current price (`price_discount` when > 0, else `price_sale`), stock |
| `yampi_check_stock`              | read             | By product id, SKU code or name → `/catalog/products/{id}/stocks`: units, blocked sale, lead time |
| `yampi_cancel_order`             | write: `cancel` (held) | Pre-dispatch only (see below). Sets the store's `cancelled` status (looked up in `/checkout/statuses`) with the reason in `status_details`. Paid orders need `confirm_paid_cancellation` |
| `yampi_update_shipping_address`  | write: `address_change` | Pre-dispatch, not pickup. Merges changed fields into the full address Yampi requires (`PUT /orders/{id}/addresses/{addressId}`) |
| `yampi_add_order_note`           | write: `note`    | `POST /orders/{id}/comments`, prefixed `[Support assistant]` |
| `yampi_refund_card_payment`      | write: `refund` (held) | Cancels the order's captured/authorized card transaction at the gateway (`PUT /checkout/transactions/{id}/payment/gateway/cancel`): a full refund only, needs `confirm_full_refund`, and only when `can_be_cancelled` |

Deliberately absent: store-wide order browsing, generic status changes (a support agent should not
mark orders paid or shipped), creating tracking events, catalog or customer edits, coupons.

### Pre-dispatch rule

An order can be cancelled or re-addressed only when it is not cancelled or delivered, has no
`track_code`, has no shipping label (`include=labels`), and its status alias is one of
`waiting_payment`, `authorized`, `paid`, `handling_products`. Yampi does not document the full list
of status aliases, so any other status is treated as possibly shipped and refused.

### Money: what the API can and cannot do

- The only refund the API offers is cancelling a **credit card** transaction at the gateway, in
  full. There is no partial refund, and no Pix, boleto or deposit refund endpoint: the tools say
  the merchant refunds those in the Yampi admin or the gateway.
- Setting an order to `cancelled` is not documented to reverse the payment, so
  `yampi_cancel_order` reports `moneyMovedByThisCall: false` and points to the card refund or the
  merchant.

### API notes encoded in `mcp/lib/client.js`

- Single resources are `{ data: {...} }`; related objects come only with `include=` and are nested
  as `{ data: ... }`; dates are PHP objects `{ date, timezone }`.
- GETs are cached by Yampi for 30 minutes; order, tracking and cart reads send `skipCache=true`.
- Rate limits are 1-minute windows per route and IP (orders: 120 reads / 30 writes per minute;
  products and SKUs: 30 per minute) → 429. 429 is retried for any method; 5xx and network errors
  for GET only (a write may have gone through: `OUTCOME_UNKNOWN`).

### Not verified against a live store

These follow the docs but could not be tested without a Yampi account:

- `q` on `/search/orders` and `/search/customers` (the search endpoints don't list their query
  parameters; `/orders` documents `q` and answers 400 pointing to `/search/orders`).
- `pix` (`pix_qr_code`, `pix_expiration_date`) on the order: documented in the order schema but not
  in the `include` list, so the tool reads it when present and says so when not.
- Whether `/orders` limits results to a recent period by default ("lista os pedidos … em um
  determinado período").
- The status aliases beyond those in the docs (see the pre-dispatch rule).

## MCP server dependencies

`mcp/` is plain CommonJS on native `fetch`, depending on `@modelcontextprotocol/sdk`, `zod` and
`@hay/plugin-sdk` (`file:` link). Like the other bundled plugins, `mcp/node_modules` is gitignored
and installed at build time:

```bash
cd plugins/core/yampi/mcp && npm install --omit=dev   # one-time, for local runs
npm run build --workspace=plugins/core/yampi           # from the repo root
npm run test  --workspace=plugins/core/yampi
```
