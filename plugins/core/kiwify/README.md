# Kiwify plugin (`hay-plugin-kiwify`)

Connects a [Kiwify](https://kiwify.com.br) account (Brazilian checkout for courses, memberships,
ebooks and events) so the Hay agent can answer buyers: "did my payment go through?", "I can't get
into the course", "is my subscription still active?", "how much is the course?", "I want my money
back".

- **Archetype:** A, local bundled MCP server (`mcp/`) spawned over stdio.
- **Auth:** an API key the producer creates in Kiwify (Apps → API → Criar API Key): client ID +
  client secret, exchanged for a bearer token (OAuth client credentials, `POST /v1/oauth/token`),
  plus the account ID sent as `x-kiwify-account-id`. Per account, so no server env vars.
- **API base:** `https://public-api.kiwify.com/v1`. Docs: <https://docs.kiwify.com.br/api-reference/general.md>,
  OpenAPI: <https://docs.kiwify.com.br/api-reference/openapi.json>.
- **Limits:** 100 calls/minute (429 is retried with backoff), no sandbox (real data only).

## Configuration

| Field          | Required | Notes                                                     |
| -------------- | -------- | --------------------------------------------------------- |
| `clientId`     | yes      | Client ID of the API key.                                 |
| `clientSecret` | yes      | Client secret of the API key. Stored encrypted.           |
| `accountId`    | yes      | Account ID, shown on the same page as the key.            |

The key needs the permissions `sales` and `products`; `sales_refund` for refunds and
`scheduled_installments` for Parcelado plans (without it the subscription tool says so and goes on).

## Tools

| Tool                      | Risk               | Playbook step                                   | Kiwify calls                                          |
| ------------------------- | ------------------ | ----------------------------------------------- | ----------------------------------------------------- |
| `kiwify_find_sales`       | read, customerData | "What did I buy? Did my Pix go through?"        | `GET /sales` over 90-day windows, matched in code     |
| `kiwify_get_sale`         | read               | "Order 9dAQA5a: paid? where's my boleto/access?"| `GET /sales/{id}` (or the window scan for a code)     |
| `kiwify_get_subscription` | read, customerData | "Is my subscription / installment plan active?" | sales scan + `GET /products/{id}` + `GET /scheduled-installments` |
| `kiwify_list_products`    | read               | "How much is the course? Is there a monthly plan?" | `GET /products` (+ `GET /products/{id}` for ≤3 matches) |
| `kiwify_refund_sale`      | refund             | Refund a purchase                               | re-read `GET /sales/{id}`, then `POST /sales/{id}/refund` |

### How the tools work around the API

- **No buyer filter on `GET /sales`.** It needs `start_date`/`end_date` (max 90 days apart). The
  tools walk 90-day windows back from today (default 90 days, up to 365) with
  `view_full_sale_details=true`, 100 per page, at most 12 requests per call, and match the buyer's
  email, phone or CPF/CNPJ in code. A capped scan says `truncated` and how to narrow it.
- **Order codes.** Buyers see the short `reference` (e.g. `9dAQA5a`); a UUID is fetched directly,
  a code is found by the window scan.
- **Access.** Kiwify reports access only for Parcelado plans (`customer_access.has_access`).
  Otherwise it is derived from the sale status (paid → access, refunded/chargeback → none) and
  marked `source: "sale_status"`.
- **Subscriptions.** The public API has no subscription endpoint. The tool groups the buyer's
  charges per product whose `payment_type` is `recurring` and reports the latest charge and the
  last paid one; it never states a cancellation or next renewal date. Parcelado plans come from
  `/scheduled-installments` (filtered to the buyer's exact email).
- **Refunds** are whole-sale (the API takes no amount). Only `paid`/`approved` sales; boleto sales
  need the buyer's Pix key (`pixKey` body field). A 5xx or network failure on the POST is
  `OUTCOME_UNKNOWN` and is never replayed.

### Identity

- `kiwify_find_sales` / `kiwify_get_subscription` are `customerData`: core runs them only for a
  verified buyer, and they search only that buyer's email/phone (a different email is refused).
  Staff (playground) can search any email, phone or CPF/CNPJ.
- `kiwify_get_sale` / `kiwify_refund_sale` open a sale only for the verified buyer who owns it, or
  when the email, phone or CPF/CNPJ the buyer typed matches the sale.
- CPF/CNPJ, phone, address and card holder are used for matching but never returned.

## mcp/ dependencies

`mcp/` declares `@modelcontextprotocol/sdk`, `zod` and `@hay/plugin-sdk`. The runtime does not
install them: run `npm install --omit=dev` in `mcp/` at build/pack time (`hay plugin pack` inlines
them). See `.claude/skills/build-plugin/reference/anti-patterns.md`, "The mcp/ dependency gap".

## Tests

`npm test` (vitest, `mcp/tests/`): fetch-stubbed flows per tool (happy paths, identity refusals,
not found, auth failure, 429/5xx, refund never replayed) and the tool-risk/i18n completeness check.
