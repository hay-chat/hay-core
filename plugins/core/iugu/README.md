# Iugu (Hay.chat plugin)

Brazilian billing and subscriptions (invoices paid by Pix, boleto or card) on
the shared `payment_provider` contract
(`packages/plugin-sdk/payment-provider/README.md`). Archetype A: a local stdio
MCP server in `mcp/` wraps the Iugu REST API v1.

## Connect

API token. Iugu offers no OAuth for merchants, so each business creates a token
in Alia (Configurações → Integrações via API → Novo, type Produção or Teste),
waits for an account administrator to approve it, and pastes it on the plugin
page. Iugu shows the token for one hour only.

- Host: `https://api.iugu.com` for live and test tokens alike.
- Auth: HTTP Basic, `base64("<token>:")` (the method Iugu recommends). The
  token is never put in the URL.
- The connection test calls `GET /v1/customers?limit=1`.

Requests carry `User-Agent: iugu-support-connector/1.0` and no Hay.chat or
merchant details.

**RSA signing:** Iugu requires RSA-signed requests for cash-out, account
configuration, split and token endpoints. None of the endpoints this plugin
calls is on that list, so a plain token works. Alia's token form mentions RSA
during creation; whether an RSA-backed ("criptografada") token also needs every
request signed is not clear from the docs and is unverified. Use a standard
token.

## Tools

| Tool                       | Risk                       | What it does                                                                                                                                                   |
| -------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iugu_find_customer`       | read, customerData         | Customer by email (CPF/CNPJ only narrows): open and overdue invoices with the total, recent invoices, subscriptions. Falls back to invoices sent to the email. |
| `iugu_get_subscription`    | read, customerData         | One subscription: active/suspended, plan, price, next renewal, recent invoices (no links).                                                                     |
| `iugu_cancel_subscription` | cancel (held for approval) | Suspend (default) or remove permanently. Staff or the verified customer of record only.                                                                        |
| `iugu_get_payment`         | read                       | One invoice in the contract shape plus due date and overdue flag. No payer data, codes or links.                                                               |
| `iugu_find_payments`       | read                       | Invoices behind an order: 32-character ids are fetched, anything else is searched as `order_id` and `external_id` (`/v1/resource_search`).                     |
| `iugu_resend_payment`      | read                       | Pix copy-paste code, boleto line + PDF and invoice link of a `pending` / `partially_paid` invoice, after identity (below).                                     |
| `iugu_duplicate_invoice`   | other_write                | 2ª via of a pending invoice / reissue of an expired one with a new due date (today to +30 days). Iugu cancels the original. Staff or verified owner.           |
| `iugu_refund`              | refund (held for approval) | Card: full or partial within 180 days. Pix: full only within 90 days. Boleto: refused (Iugu cannot refund it). Staff or verified owner.                        |
| `iugu_refund_status`       | read                       | Refunded amount, date and Pix refund id from the invoice.                                                                                                      |

### Identity

- `iugu_find_customer`, `iugu_get_subscription`: staff, or the customer core
  verified whose email/phone matches the record. A verified customer is always
  searched by their own email.
- `iugu_resend_payment`: the above, or a shopper whose typed email/phone matches
  the invoice (its `email`, `payer_email`, payer phone, or its customer's)
  (contract rule 2). Mismatches return `PRECONDITION` / `IDENTITY_MISMATCH`
  without echoing anything from the record.
- Writes (`iugu_duplicate_invoice`, `iugu_refund`, `iugu_cancel_subscription`):
  staff or the verified customer of record only. A typed email/phone is never
  enough.
- Never returned: customer notes, custom variables, invoice logs, addresses,
  full CPF/CNPJ, `cc_emails`.

### Money rules

- Iugu has **no idempotency key**. Refunds use the contract's bound and the
  duplicate check against the invoice's `refunded_cents` / `refunded_at_iso`.
  Iugu keeps only a running refunded total, so a repeat after two partial
  refunds no longer equals it: any refund recorded in the last 10 minutes
  blocks another one on the invoice (`RECENT_REFUND`).
  POSTs and DELETEs are never replayed after a timeout or 5xx
  (`OUTCOME_UNKNOWN`). A 429 is retried after `Retry-After` (≤ 5 s).
- Only `paid` invoices are refunded; `externally_paid` (paid outside Iugu) is
  refused. A refund needs available balance in the Iugu account; Iugu's
  refusal ("Sem saldo disponível para reembolso") comes back as
  `PROVIDER_REFUSED`.
- Iugu has no refund objects and no "processing" state: a refund it records
  is reported as `succeeded` (card: the statement date depends on the issuer).
- The payment method of a paid invoice is read from `payment_method` / the
  `payment_method` variable (e.g. `iugu_pix`), then card or Pix data. An
  invoice whose method cannot be told is not refunded.
- A second copy is sent with `current_fines_option: true` and
  `keep_early_payment_discount: true`, so only the due date changes.

## Not covered

- Changing a due date in place (`PUT /v1/invoices/{id}/change_due_date`): only
  for Pix/card-only invoices; the second copy covers every method.
- Triggering Iugu's own invoice email (`/send_email`), cancelling an invoice,
  creating invoices or customers, plan changes, reactivating a subscription.
- Marketplace sub-accounts: the token's own account only.

## Docs

- Auth: https://dev.iugu.com/reference/autenticação, https://dev.iugu.com/docs/tokens-de-autenticacao
- Errors: https://dev.iugu.com/reference/erros
- Invoices: https://dev.iugu.com/reference/buscar-fatura, https://dev.iugu.com/reference/listar-faturas, https://dev.iugu.com/reference/status, https://dev.iugu.com/reference/buscar-fatura-por-ids-externos
- Second copy: https://dev.iugu.com/reference/gerar-segunda-via, https://dev.iugu.com/reference/reemissao-de-fatura-expirada
- Refunds: https://dev.iugu.com/reference/reembolsar-fatura, https://dev.iugu.com/docs/estorno, https://dev.iugu.com/docs/realizar-o-reembolso-de-faturas-estorno-por-api
- Customers: https://dev.iugu.com/reference/listar-cliente, https://dev.iugu.com/reference/buscar-cliente
- Subscriptions: https://dev.iugu.com/reference/listar-assinaturas, https://dev.iugu.com/reference/buscar-assinatura, https://dev.iugu.com/reference/suspender-assinatura, https://dev.iugu.com/reference/remover-assinatura

## Develop

```bash
npm run build --workspace=plugins/core/iugu
npm run test  --workspace=plugins/core/iugu   # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`; install its deps with
`npm install` inside `mcp/` (its `node_modules` is gitignored, see the
build-plugin skill's "mcp/ dependency gap").
