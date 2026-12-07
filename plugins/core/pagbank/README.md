# PagBank (Hay.chat plugin)

Payment provider on the shared `payment_provider` contract
(`packages/plugin-sdk/payment-provider/README.md`), next to Mercado Pago and
Pagar.me. Archetype A: a local stdio MCP server in `mcp/` wraps the PagBank
Orders API (v4.1).

## Connect

Merchant token, sent as `Authorization: Bearer <token>`. The merchant pastes it
from their PagBank account (desktop): **Vendas → Integrações → Gerar Token**.
Sandbox tokens come from the developer portal (portaldev.pagbank.com.br, tab
**Tokens**) and only work on the sandbox host; the **Sandbox account** field
picks the host:

| Environment | Host                                |
| ----------- | ----------------------------------- |
| Production  | `https://api.pagseguro.com`         |
| Sandbox     | `https://sandbox.api.pagseguro.com` |

`onValidateAuth` asks for an order id that cannot exist: 404 means the token
was accepted, 401/403 that it was rejected. No server env vars are needed.

### Why not PagBank Connect (OAuth)

PagBank Connect is an OAuth2 authorization-code flow (authorize at
`connect.pagbank.com.br/oauth2/authorize`, scopes `payments.read`,
`payments.refund`, …), and the payment-provider contract asks for OAuth where
offered. Its token exchange (`POST /oauth2/token`) takes the application's
`X_CLIENT_ID` / `X_CLIENT_SECRET` as **headers**, plus the application owner's
own Bearer token, and returns `expires_in` as a string.

Core can now make that exchange (and the refresh); the plugin still ships with
the pasted token and has not been moved to Connect. Moving it means registering
a PagBank application, then declaring on `register.auth.oauth2`:

```ts
tokenRequestFormat: "json",
tokenEndpointAuth: { type: "headers", idHeader: "X_CLIENT_ID", secretHeader: "X_CLIENT_SECRET" },
// The application owner's token stays on the Hay server; the plugin never reads it.
tokenRequestEnvHeaders: { Authorization: { env: "PAGBANK_CONNECT_OWNER_TOKEN", prefix: "Bearer " } },
```

with `PAGBANK_CONNECT_OWNER_TOKEN` (and the client id / secret variables) in
`hay-plugin.env`, and the token host in `hay-plugin.oauthHosts`. Core reads a
string `expires_in` as a number. Not tried against PagBank: the body encoding
and the sandbox hosts must be checked against a real application first, and the
MCP server would have to take the per-merchant access token instead of the
pasted one.

## Tools

| Tool                     | Risk                                    | What it does                                                                                                                                                                  |
| ------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pagbank_get_payment`    | read                                    | One payment (charge `CHAR_…`, or an order `ORDE_…`) in the contract shape, with Pix expiry, boleto due date, card brand/last digits and the store reference. No Pix code. |
| `pagbank_find_payments`  | read                                    | Payments behind store order ids: PagBank order ids and charge ids (e.g. the WooCommerce `transactionId`). Flags whether each matches the store order number.                 |
| `pagbank_resend_payment` | read                                    | Pix copy-paste code + QR PNG link, or boleto line + PDF link, of a pending payment, only after the shopper's email or phone matches the PagBank order's customer.         |
| `pagbank_refund`         | refund (destructive, held for approval) | Full or partial refund (`POST /charges/{id}/cancel` with `amount.value` in cents), bounded by what is still refundable, with a deterministic `x-idempotency-key`.             |
| `pagbank_refund_status`  | read                                    | Refunded total and refundable remainder of a payment, with a per-method note for the customer.                                                                                |

## Mapping notes

- Charge `status` → contract: `WAITING`/`IN_ANALYSIS` → pending (expired Pix →
  cancelled), `AUTHORIZED` → authorized, `PAID` → paid (partially_refunded /
  refunded from `amount.summary.refunded`), `DECLINED` → failed, `CANCELED` →
  cancelled, or refunded when it had been paid.
- A "classic" Pix order holds `qr_codes[]` and no charge until it is paid; it is
  reported as one pending Pix payment whose id is the order id.
- PagBank keeps no refund list, only the refunded total per charge, so refunds
  are one entry with that total (`succeeded`: PagBank accepted it). Its API does
  not say when a Pix refund reaches the payer's bank; the tool text tells the
  agent not to say the money arrived. Boleto refunds go to the payer's PagBank
  balance (PagBank docs).
- With no refund dates, the contract's 10-minute duplicate check has nothing to
  compare; the deterministic idempotency key and the refund bound (re-read
  before each refund) prevent a double refund.
- PagBank cannot be searched by the store's own order number (only
  `GET /orders/{id}` and `GET /orders?charge_id=` exist), so `find_payments`
  needs a PagBank id from the store order.
- Error codes: `40004 rate_limit` (HTTP 400) → retried, then `RATE_LIMITED`;
  `40008 refund_temporarily_unavailable` → retryable `PROVIDER_DOWN` (nothing
  refunded); `40005 idempotency_key_in_use` → `OUTCOME_UNKNOWN`;
  `40007 unabled_refund` → `PRECONDITION`.

## Docs used

- Environments: https://developer.pagbank.com.br/docs/ambientes-disponiveis
- Token: https://developer.pagbank.com.br/docs/token-de-autenticacao
- Connect: https://developer.pagbank.com.br/docs/connect, https://developer.pagbank.com.br/docs/connect-authorization, https://developer.pagbank.com.br/reference/obter-access-token
- Order object and statuses: https://developer.pagbank.com.br/reference/objeto-order
- Orders: https://developer.pagbank.com.br/reference/consultar-pedido, https://developer.pagbank.com.br/reference/consultar-pedido-parametros
- Charge: https://developer.pagbank.com.br/reference/consultar-pagamento
- Refund (cancel): https://developer.pagbank.com.br/reference/cancelar-pagamento
- Partial refunds and per-method rules: https://developer.pagbank.com.br/docs/servicos-de-pedidos-e-pagamentos
- Pix (v2, QR on the charge): https://developer.pagbank.com.br/reference/criar-pedido-com-qr-code-pix-v2
- Boleto fields: https://developer.pagbank.com.br/reference/criar-pagar-pedido-com-boleto
- Errors: https://developer.pagbank.com.br/reference/codigos-de-erro-order
- Idempotency: https://developer.pagbank.com.br/docs/chaves-publicas-e-de-idempotencia; header name `x-idempotency-key` as listed on https://developer.pagbank.com.br/reference/criar-estorno-de-pagamento (the cancel page does not list it).

## Develop

```bash
npm run build --workspace=plugins/core/pagbank
npm run test --workspace=plugins/core/pagbank   # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`; install its deps with
`npm install` inside `mcp/` when running it outside the monorepo.
