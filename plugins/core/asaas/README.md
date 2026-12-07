# Asaas (Hay.chat plugin)

Brazilian billing for service businesses (Pix, boleto, card, subscriptions) on
the shared `payment_provider` contract
(`packages/plugin-sdk/payment-provider/README.md`). Archetype A: a local stdio
MCP server in `mcp/` wraps the Asaas REST API v3.

## Connect

API key. Asaas offers no OAuth for merchants, so each business creates a key in
Asaas (Integrações → Chaves de API; the key is shown once) and pastes it on the
plugin page. The key is sent in the `access_token` header.

- Production: `https://api.asaas.com/v3`, keys start with `$aact_prod_`.
- Sandbox: `https://api-sandbox.asaas.com/v3`, keys start with `$aact_hmlg_`.
  Turn on **Sandbox account** to use it.

The connection test lists one customer and says when the key belongs to the
other environment. Asaas disables keys unused for 3 months.

Requests carry `User-Agent: asaas-support-connector/1.0` (Asaas requires a
User-Agent for accounts created since 2024-06-13) and no Hay.chat or merchant
details.

## Tools

| Tool                     | Risk                                    | What it does                                                                                                                                                 |
| ------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `asaas_find_customer`    | read                                    | Customer by CPF/CNPJ (or a verified customer's email): open and overdue charges with the total, recent charges, subscriptions. Identity-gated (below).        |
| `asaas_get_subscription` | read                                    | One subscription: status, value, cycle, next due date, latest charges. Identity-gated.                                                                       |
| `asaas_get_payment`      | read                                    | One charge in the contract shape, plus due date and overdue flag. Never returns the Pix code, boleto line or invoice link.                                   |
| `asaas_find_payments`    | read                                    | Charges behind an order: `pay_…` ids are fetched, anything else and the order id are searched as `externalReference`.                                         |
| `asaas_resend_payment`   | read                                    | Second copy (segunda via) of a PENDING or OVERDUE charge: Pix copy-paste code, boleto digitable line + PDF, invoice link. Only after the email/phone matches. |
| `asaas_refund`           | refund (destructive, held for approval) | Pix / card: full or partial, bounded by what is still refundable. Boleto: full only, returns the link where the customer enters their bank details.         |
| `asaas_refund_status`    | read                                    | Refunds of a charge (`PENDING` → pending, `DONE` → succeeded, `CANCELLED` → failed) with receipt links.                                                     |
| `asaas_create_charge`    | other_write                             | New Pix / boleto / card / customer-chooses charge for an existing customer; returns the invoice link.                                                       |

### Identity

- `asaas_find_customer` and `asaas_create_charge`: staff; the customer core
  verified (their email/phone matches the Asaas customer); or a shopper who
  gives the CPF/CNPJ **and** a matching email or phone. An email alone is not
  enough for an unverified shopper.
- `asaas_resend_payment`, `asaas_get_subscription`: staff, the verified
  customer, or a matching email/phone against the record's customer (contract
  rule 2). Mismatches return `PRECONDITION` / `IDENTITY_MISMATCH` without
  echoing anything from the record.

### Money rules

- Asaas has **no idempotency header** for refunds or charges. Refunds use the
  contract's bound and duplicate check, plus a reference derived from
  `refundIdempotencyKey` written into the refund description and looked for
  before posting. Charges are deduplicated by `externalReference` + amount.
  POSTs are never replayed after a timeout or 5xx (`OUTCOME_UNKNOWN`).
- Only `RECEIVED` / `CONFIRMED` charges are refunded. `RECEIVED_IN_CASH` and
  `DUNNING_RECEIVED` (cash, debt collection) are refused and handed off; that
  `DUNNING_RECEIVED` cannot be refunded through `/refund` is an assumption,
  not verified in the docs.
- Asaas keeps its fees on a refund, and a Pix refund right after receipt can
  fail when the account balance is too low (400, passed through).
- Asaas refunds have no id; `refundId` is the Pix end-to-end id when present.
- Asaas date-times have no offset; they are read as Brasília time (-03:00).

## Not covered

- Asaas has no documented endpoint to re-send its own email/SMS notification;
  the agent sends the second copy in the conversation instead.
- Changing a due date, cancelling or editing a charge or subscription, and
  creating customers are left to the team.

## Docs

- Auth and hosts: https://docs.asaas.com/docs/authentication-2
- Customers: https://docs.asaas.com/reference/list-customers
- Payments: https://docs.asaas.com/reference/list-payments, https://docs.asaas.com/reference/create-new-payment
- Pix QR code: https://docs.asaas.com/reference/get-qr-code-for-pix-payments
- Boleto line: https://docs.asaas.com/reference/get-digitable-bill-line
- Refunds: https://docs.asaas.com/reference/refund-payment, https://docs.asaas.com/reference/refund-bank-slip, https://docs.asaas.com/reference/retrieve-refunds-of-a-single-payment, https://docs.asaas.com/docs/refunds
- Subscriptions: https://docs.asaas.com/reference/list-subscriptions, https://docs.asaas.com/reference/list-payments-of-a-subscription
- Rate limits: https://docs.asaas.com/docs/requests-blocked-due-to-missing-rate-limit-control

## Develop

```bash
npm run build --workspace=plugins/core/asaas
npm run test  --workspace=plugins/core/asaas   # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`; install its deps with
`npm install` inside `mcp/` (its `node_modules` is gitignored, see the
build-plugin skill's "mcp/ dependency gap").
