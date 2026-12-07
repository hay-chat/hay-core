# Appmax (Hay.chat plugin)

Appmax is a Brazilian payment gateway (card, Pix, boleto) used by dropshipping
stores and infoproduct sellers. Archetype A: a local stdio MCP server in `mcp/`
wraps the Appmax API (`https://api.appmax.com.br/v1`).

Not on the shared `payment_provider` contract: Appmax's API cannot return a
Pix code or boleto link for an existing order (no resend) and has no order
search, so the contract's `find_payments` / `resend_payment` cannot be honoured.

## Connect

The merchant generates the store's **merchant credentials** in the Appmax panel
(**API → Credenciais → Gerar credenciais**; the menu item is enabled by Appmax
on request) and pastes the Client ID and Client Secret. The MCP server exchanges
them for a 1-hour bearer token (`POST {auth}/oauth2/token`, `client_credentials`,
form-encoded), caches it until a minute before expiry and fetches a new one on a
401. There is no refresh token. `onValidateAuth` gets a token and reads
`GET /v1/merchant`. An advanced `environment` field switches to the sandbox
hosts (`*.sandboxappmax.com.br`).

No server env vars are needed. App Store (multi-merchant install) credentials
are not supported: they cannot call the transactional API.

## Tools

| Tool                        | Risk                                    | What it does                                                                                                                                                                 |
| --------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appmax_get_order`          | read                                    | One order by number: status + meaning, method, paid date, installments, card brand/last 4, Pix dates, BRL amounts, refund date. Staff, the verified customer of record, or a shopper whose checkout email matches. Never the CPF, customer id or metadata. |
| `appmax_find_subscriptions` | read, customerData                      | The verified customer's subscriptions (by their own email/phone; staff: any email, phone or CPF/CNPJ), each charge with the order number it created. Hits are filtered to the caller. |
| `appmax_refund_order`       | refund (destructive, held for approval) | Full or partial refund (`POST /v1/orders/refund-request`) of a paid card/Pix order, bounded by `total_paid`. Staff or the verified customer of record only. Refuses boleto (panel-only), refunded, in-review, chargeback and unpaid orders. |
| `appmax_refund_status`      | read                                    | A refund by id (`GET /v1/refunds/{id}`) plus the order's status, after the same identity check as `appmax_get_order`.                                                        |

## Safety notes

- A CPF never opens an order: the only proof accepted is the verified customer
  core sends, staff, or the checkout email on the order (orders carry no phone).
- Appmax documents no idempotency key for refunds, and an order shows only the
  `refunded_at` of an approved refund (a pending one leaves no trace). Before
  the refund POST the server writes `hay_refund_requested_at` into the order's
  own metadata (`PATCH /v1/orders/{id}`, which merges keys); after it,
  `hay_refund_id`. Any order carrying the marker is refused
  (`REFUND_ALREADY_REQUESTED`), across restarts and after an `OUTCOME_UNKNOWN`.
  If the marker cannot be written, nothing is refunded. A clear 4xx refusal from
  Appmax lifts the marker. Any order that already shows a refund date is refused.
- Anyone but staff gets the same `NOT_FOUND` answer for a missing order (or
  refund) and one that is not theirs, so order numbers cannot be probed.
- Refund POSTs are never replayed on a timeout or 5xx. 429 has no `Retry-After`
  header: reads back off 1s, 2s.

## What the API does not offer (so neither does the plugin)

- Listing or searching orders by customer (only `GET /v1/orders/{id}`). The
  subscription list is the only customer → orders link.
- Reading a tracking code (`POST /v1/orders/shipping-tracking-code` only writes).
- Reading the Pix copy-paste code or boleto link of an existing order (they are
  only returned when the payment is created).
- Refunding boleto orders (panel only).

## Docs used

- Base URLs, auth header, envelope, errors, centavos: https://docs.appmax.com.br/api-reference/introduction
- Merchant credentials from the panel: https://docs.appmax.com.br/guides/meus-tokens
- Token lifetime, no refresh token: https://docs.appmax.com.br/guides/autenticacao
- Sandbox/production hosts: https://docs.appmax.com.br/guides/ambientes
- Rate limit: https://docs.appmax.com.br/guides/rate-limit
- Order: https://docs.appmax.com.br/api-reference/orders/consultar-pedido
- Order statuses: https://docs.appmax.com.br/guides/status-pedidos
- Order metadata: https://docs.appmax.com.br/api-reference/orders/atualizar-metadata, https://docs.appmax.com.br/guides/metadata
- Refund: https://docs.appmax.com.br/api-reference/refunds/criar-estorno, https://docs.appmax.com.br/api-reference/refunds/consultar-estorno
- Subscriptions: https://docs.appmax.com.br/api-reference/subscriptions/listar-assinaturas
- Merchant: https://docs.appmax.com.br/api-reference/merchant/consultar-lojista
- Full spec: https://docs.appmax.com.br/downloads/appmax-openapi.yaml

## Develop

```bash
npm run build --workspace=plugins/core/appmax
npm run test --workspace=plugins/core/appmax   # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`; install its deps with
`npm install` inside `mcp/` when running it outside the monorepo.
