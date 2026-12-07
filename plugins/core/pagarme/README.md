# Pagar.me (Hay.chat plugin)

Payment provider on the shared `payment_provider` contract
(`packages/plugin-sdk/payment-provider/README.md`), next to Mercado Pago.
Archetype A: a local stdio MCP server in `mcp/` wraps the Pagar.me API v5
(`https://api.pagar.me/core/v5`).

## Connect

Secret key, HTTP Basic auth (key as the user, empty password). Pagar.me offers
no merchant OAuth for API v5, so the merchant pastes the key from the Pagar.me
dashboard → **Desenvolvimento → Chaves** (`sk_…` live, `sk_test_…` test; both
use the same host). `onValidateAuth` reads one charge to check it. Accounts with
an IP/domain allowlist answer 403 until Hay.chat's egress IPs are allowed.

No server env vars are needed.

## Tools

| Tool                     | Risk                                    | What it does                                                                                                                                                            |
| ------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pagarme_get_payment`    | read                                    | One charge (`ch_…`) in the contract shape, plus Pix expiry, boleto due date, card brand/last four and the decline reason. Never the Pix code or boleto line.            |
| `pagarme_find_payments`  | read                                    | Charges behind an order: charge ids, Pagar.me order ids (`or_…`), or the store order number searched as the order/charge `code`.                                        |
| `pagarme_resend_payment` | read                                    | Pix copy-paste code + QR link, or boleto line + page, of a pending charge, only after the shopper's email or phone matches the charge's customer. Not after expiry/due. |
| `pagarme_refund`         | refund (destructive, held for approval) | Full or partial refund (`DELETE /charges/{id}`), bounded by what is still refundable, with a deterministic `idempotency-key` and a 10-minute duplicate guard.           |
| `pagarme_refund_status`  | read                                    | Refunded total and the state of the latest refund; a Pix/boleto refund Pagar.me has not confirmed (`pending_refund`) is `pending`.                                      |
| `pagarme_find_customer`  | read, customerData                      | The verified customer by email (or CPF/CNPJ, returned only if it matches them), with their recent charges.                                                              |

## Mapping notes

- Charge `status` → contract: `pending`/`processing` → pending (authorised card →
  `authorized`), `paid`/`overpaid`/`underpaid` → paid, `canceled` → cancelled
  (or refunded when it had been paid), `failed` → failed, `chargedback` →
  in_dispute.
- Pagar.me keeps no refund list on a charge: the refunded total comes from
  `canceled_amount`, the state from `last_transaction.status`. Several partial
  refunds show as one entry with the total.

## Docs used

- Auth: https://docs.pagar.me/reference/autenticação-2
- Charges: https://docs.pagar.me/reference/obter-cobrança, https://docs.pagar.me/reference/listar-cobranças
- Refund (cancel): https://docs.pagar.me/reference/cancelar-cobrança
- Orders: https://docs.pagar.me/reference/obter-pedido, https://docs.pagar.me/reference/listar-pedidos
- Customers: https://docs.pagar.me/reference/listar-clientes-1, https://docs.pagar.me/reference/obter-cliente-1
- Pix / boleto fields and statuses: https://docs.pagar.me/reference/pix-2, https://docs.pagar.me/reference/boleto-1, https://docs.pagar.me/docs/cobrança
- Chargeback status: https://docs.pagar.me/page/chargeback-novo-status-na-cobrança
- Errors / rate limit: https://docs.pagar.me/reference/erros-1, https://docs.pagar.me/reference/rate-limit
- `idempotency-key` header: not on the reference page; taken from Pagar.me's own client (`pagarme/pagarme-core-api-php`, `ChargesController::cancelCharge`).

## Develop

```bash
npm run build --workspace=plugins/core/pagarme
npm run test --workspace=plugins/core/pagarme   # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`; install its deps with
`npm install` inside `mcp/` when running it outside the monorepo.
