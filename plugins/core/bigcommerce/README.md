# BigCommerce plugin

Connects a [BigCommerce](https://www.bigcommerce.com) store so the agent can find a customer's
orders, read an order (status, items, shipments and tracking, totals), answer price and stock
questions, change the delivery address of an unshipped order, and cancel or refund an order with
approval.

API docs: <https://docs.bigcommerce.com/developer/api-reference/rest/admin> (index:
<https://docs.bigcommerce.com/developer/llms.txt>).

## How it connects

A **store-level API account** (no app, no app review): the merchant creates it in the control
panel under **Settings → Store-level API accounts**
([docs](https://docs.bigcommerce.com/docs/start/authentication/api-accounts)). Every request goes
to the fixed host `https://api.bigcommerce.com/stores/{store_hash}/v2|v3/…` with the account's
token in `X-Auth-Token`. Tokens do not expire; scopes are fixed when the account is created, so a
missing scope means creating a new account.

| Field         | Secret | Meaning |
| ------------- | ------ | ------- |
| `storeHash`   | no     | The store hash. A pasted API path or `store-<hash>.mybigcommerce.com` host is reduced to the hash; anything that is not `^[a-z0-9]{3,32}$` is refused (it goes into the URL path). The MCP server re-checks it before every request. |
| `accessToken` | yes    | `X-Auth-Token` (the auth method's config field) |

Scopes the account needs:

| Scope                         | Why |
| ----------------------------- | --- |
| Orders: **modify**            | read orders, cancel, change the shipping address, refund quotes and refunds (`store_v2_orders`) |
| Customers: read-only          | find the customer's account |
| Products: read-only           | product search |
| Information & Settings: read-only | store currency and storefront URL, connection check |

`onValidateAuth` calls `GET /v2/store` (token + hash), then `GET /v2/orders?limit=1`,
`/v3/customers?limit=1` and `/v3/catalog/products?limit=1` and names every scope that answers 403.
Write access cannot be checked without writing: an account with Orders read-only passes, and the
write tools then answer `SCOPE_MISSING`. No server env vars are needed.

## Tools

One tool per support step, prefixed `bigcommerce_`. Reads return projections, never raw API objects
(no staff notes, IP addresses, cost prices or customer notes).

| Tool | Risk | What it does / precondition |
| ---- | ---- | --------------------------- |
| `bigcommerce_find_customer` | read (customer data) | Account by exact email (`/v3/customers?email:in=`) or phone (`phone:in`, checked with `samePhone`; several matches → ask for the email) + 5 recent orders |
| `bigcommerce_list_customer_orders` | read (customer data) | `/v2/orders?email=` and `?customer_id=`, merged, newest first; each order re-checked against the email/account |
| `bigcommerce_get_order` | read | `/v2/orders/{id}` + products, shipments, shipping addresses: status, payment status, items, totals, carrier, tracking number and link, `supportSummary` |
| `bigcommerce_search_products` | read | `/v3/catalog/products?keyword=&is_visible=true&include=variants`: `calculated_price`, regular price when on sale, availability, stock by `inventory_tracking`, variants, storefront link |
| `bigcommerce_calculate_refund` | read | Refund quote (`POST …/payment_actions/refund_quotes`, changes nothing): amount, tax, refund method |
| `bigcommerce_update_shipping_address` | write: `customer_update` | Verified owner or staff only; pre-dispatch only. Merges the changed fields into the full current address and PUTs it (`/v2/orders/{id}/shipping_addresses/{addressId}`). BigCommerce does not recalculate shipping or tax |
| `bigcommerce_cancel_order` | write: `cancel` (held) | Verified owner or staff only; pre-dispatch only. `PUT /v2/orders/{id} {status_id: 5}` with the reason appended to `staff_notes`. Does not refund |
| `bigcommerce_create_refund` | write: `refund` (held) | Verified owner or staff only; paid orders. Items (sku / order product id + quantity), shipping and/or a custom amount, never above what is left. Quotes, picks an option whose payments are all online, then `POST …/payment_actions/refunds`. Offline-only (store credit, manual) → refused, the store team refunds |

Deliberately absent: store-wide order browsing, generic status changes (marking orders shipped or
paid), creating shipments, catalog or customer edits, coupons.

### Who may open or change an order

- **Read one order** (`get_order`, `calculate_refund`): staff, the verified customer it belongs to,
  or a shopper who gave the email/phone on it (`assertRecordAccess`). Matched against the billing
  email/phone, then the account behind `customer_id` (`GET /v3/customers?id:in=`).
- **Change an order** (address, cancel, refund): staff or the **verified** customer of record only.
  A typed email or phone is never enough for a write.

### Pre-dispatch rule

Cancel and address change need status 1 Pending, 7 Awaiting Payment, 11 Awaiting Fulfillment or
12 Manual Verification Required, `items_shipped` 0 and no shipment. Status 9 Awaiting Shipment
("pulled and packaged") is refused on purpose.

### Replay policy

429 is retried for any method after `X-Rate-Limit-Time-Reset-Ms` (capped at 15 s). 5xx and network
errors are retried for GETs and the refund quote only; a failed cancel, address change or refund
answers `OUTCOME_UNKNOWN` and tells the agent to check the order first.

## Not verified against a live store

- Whether `GET /v2/orders?email=` matches the billing email only or also the account email (the
  tool queries both email and `customer_id` and filters the results itself).
- Whether the shipping-address PUT merges or replaces (the docs do not say), hence the full merged
  body.
- Which payment providers a quote marks `offline` in practice beyond store credit and manual payments.
- Whether setting status 5 voids an authorised payment on some gateways (the tool never claims a refund).

## MCP server dependencies

`mcp/` is plain CommonJS on native `fetch`, depending on `@modelcontextprotocol/sdk`, `zod` and
`@hay/plugin-sdk` (`file:` link). Like the other bundled plugins, `mcp/node_modules` is gitignored
and installed at build time:

```bash
cd plugins/core/bigcommerce/mcp && npm install --omit=dev   # one-time, for local runs
npm run build --workspace=plugins/core/bigcommerce           # from the repo root
npm run test  --workspace=plugins/core/bigcommerce
```
