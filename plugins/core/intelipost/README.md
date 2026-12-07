# Intelipost (Hay.chat plugin)

Read-only shipping tools for [Intelipost](https://www.intelipost.com.br), the
Brazilian shipping management platform (TMS) that stores' orders, carriers and
tracking run through. Archetype A: a local stdio MCP server in `mcp/` calls the
Intelipost REST API with the merchant's own API key.

## Connect

There is no Hay.chat-wide Intelipost app: each merchant connects their own account.

| Field          | What it is                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------- |
| API key        | The `api-key` Intelipost support or the account manager issues. Encrypted.                    |
| Origin CEP     | The ship-from CEP used for quotes when the agent is not given one.                            |
| Stale tracking | Days without movement after which a shipped parcel counts as stuck (default 5). Advanced.     |

The connection test (`onValidateAuth`) calls `GET /info` (the account's delivery
methods) with the key and requires `status: "OK"`. No server env vars are needed.

## Tools

Both tools only read (`mcp/tool-risk.js`).

| Tool                        | What it does                                                                                                                                                                                                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `intelipost_track_shipment` | Tracking code **or** order number → per parcel: `stage`, Intelipost's status label, `statusDescription`, `lastEvent`, `events` (newest first, up to 15), `estimatedDelivery`, `shippedAt`, `deliveredAt`, `deliveredLate`, `tracking` (stale flag); plus carrier, service, `trackingUrl` and a `summary`. |
| `intelipost_quote_shipping` | Items (weight kg, dimensions cm, unit price, quantity, optional SKU) to a CEP → offered options sorted by price (service, carrier, price as the customer pays it, business days, estimated date), cheapest and fastest in `summary`.                                              |

### Who sees what

- **Tracking code**: anyone. The answer holds only what the code shows on a
  carrier's site (status, events, estimate, carrier). Order numbers and the
  destination city are added only when the caller owns the order.
- **Order number**: staff, the verified customer of the conversation (their
  email/phone matches the order's recipient), or a caller who passes the email or
  phone on the order. An unverified caller with neither is asked for it before any
  request. A wrong email and a non-existent order get the same answer.
- Never returned: the recipient's street, number, CEP, CPF/CNPJ, email, phone or
  surname; event addresses (only city/UF); invoices, warehouse, origin contacts and
  `additional_information`.

The tool is not marked `customerData`: a tracking code must work for an
unverified caller, so the order-number gate lives in the tool.

### Stages

`stage` maps Intelipost's macro states (`GET /tracking/macro_states`):
`preparing` (NEW, CREATED_AT_LOGISTIC_PROVIDER, LABEL_CREATED),
`action_required` (CLARIFY_ADDRESS, CLARIFY_LABEL_FAIL), `ready_to_ship`
(READY_FOR_SHIPPING, WAITING_FOR_DROP_OFF), `in_transit` (SHIPPED, IN_TRANSIT),
`out_for_delivery` (TO_BE_DELIVERED), `delivered`, `delivery_failed`
(DELIVERY_FAILED, CLARIFY_DELIVERY_FAIL), `canceled` (CANCELLED,
RETURN_CANCELLED, AUTHORIZATION_CODE_EXPIRED), else `unknown`.

Errors use the shared codes: `BAD_INPUT`, `PRECONDITION` (identity needed, no
origin CEP), `NOT_FOUND`, `AUTH_FAILED` (401), `SCOPE_MISSING` (403),
`RATE_LIMITED` (429), `PROVIDER_DOWN`. Network errors, 429 (waiting
`ratelimit-reset`, at most 5 s) and 5xx are retried once; every call is
side-effect free.

Out of scope: creating, changing or cancelling shipment orders, labels, pickup
points, the status webhook.

## Intelipost API notes

Verified against the TMS Embarcador docs at https://docs.intelipost.com.br
(project `tms-embarcador`; OpenAPI document `reference/openapi.json`):

- Base `https://api.intelipost.com.br/api/v1`, key in an `api-key` header
  (`docs/introducao/api-endpoint-e-autenticacao.md`).
- `platform`, `platform-version`, `plugin`, `plugin-version` headers identify the
  connector (`docs/introducao/api-headers.md`; optional in the OpenAPI). The plugin
  sends neutral values (`support-agent`), nothing naming the merchant or Hay.chat.
- Envelope `{ status: "OK" | "ERROR", messages: [{ type, text, key }], content }`.
- `GET /shipment_order/tracking_code/{code}` (content: array),
  `GET /shipment_order/{order_number}`, `GET /shipment_order/sales_order_number/{n}`
  (content: `{ shipment_orders: [...] }`), `GET /shipment_order/end_customer/{n}`,
  `POST /quote_by_product`, `GET /info`.
- 429 with `ratelimit-reset` (`docs/introducao/Rate-Limit.md`).

Not verified (no sandbox key): how an unknown tracking code or order number is
answered (404, a 400 with a "not found" message, or an empty 200 are all read as
not found), and whether `tracking_url` is present on every lookup (the reference
shows it only on `GET /shipment_order/{n}`).

## MCP dependencies

`mcp/package.json` declares `@modelcontextprotocol/sdk`, `zod` and the SDK.
Install them in `mcp/` (`npm install --omit=dev`); `mcp/node_modules` is
gitignored, as for the other archetype A plugins.
