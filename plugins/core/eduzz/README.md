# Eduzz plugin (`hay-plugin-eduzz`)

Connects an [Eduzz](https://www.eduzz.com) producer account (Brazilian platform for courses,
ebooks, memberships and events) so the Hay agent can answer buyers: "did my Pix go through?",
"where is my boleto?", "is my subscription active, when is the next charge?", "my card was
declined", "cancel my subscription", "how much is the course?".

- **Archetype:** A, local bundled MCP server (`mcp/`) spawned over stdio.
- **Auth:** the producer's own Eduzz app (console.eduzz.com → Meus Aplicativos → Novo Aplicativo):
  client ID + client secret, exchanged for a bearer token with the OAuth2 `client_credentials`
  grant (`POST https://accounts-api.eduzz.com/oauth/token`, JSON body). The token acts on the app
  owner's account. Per producer, so no server env vars.
- **API base:** `https://api.eduzz.com` (MyEduzz API v1). Docs: <https://developers.eduzz.com/docs/api>,
  auth: <https://developers.eduzz.com/docs/api/app-token>, OpenAPI: <https://developers.eduzz.com/api/openapi>.
- **Limits:** sales and customers allow 30 requests/minute (429 is retried with backoff). No sandbox.

## Configuration

| Field          | Required | Notes                                             |
| -------------- | -------- | ------------------------------------------------- |
| `clientId`     | yes      | Client ID of the Eduzz app.                       |
| `clientSecret` | yes      | Client secret of the same app. Stored encrypted.  |

The app needs the scopes `myeduzz_sales_read`, `myeduzz_subscriptions_read`,
`myeduzz_products_read` and, for cancelling and the change-card email,
`myeduzz_subscriptions_write`. A 403 names the missing scope.

Eduzz keeps **one active token per app**: a new token invalidates the previous one. The client
fetches a new token once when one is rejected, but the producer should create an app used only by
Hay.chat, or two integrations sharing an app will keep logging each other out.

## Tools

| Tool                           | Risk               | Playbook step                                      | Eduzz calls                                                  |
| ------------------------------ | ------------------ | -------------------------------------------------- | ------------------------------------------------------------ |
| `eduzz_find_purchases`         | read, customerData | "What did I buy? Did my Pix go through?"           | `GET /myeduzz/v1/sales?buyerEmail=` (or `buyerDocument=`)    |
| `eduzz_get_purchase`           | read               | "Sale 84512377: paid? where is my boleto? refund?" | `GET /myeduzz/v1/sales/{id}`                                 |
| `eduzz_get_subscription`       | read, customerData | "Is my subscription active? Next charge?"          | `GET /myeduzz/v1/subscriptions/customers/{email}` (or `/{id}`) + `/{id}/invoices` |
| `eduzz_send_card_update_email` | other_write        | "My card was declined / expired"                   | `PUT /myeduzz/v1/subscriptions/{id}/send-card-change-email`  |
| `eduzz_cancel_subscription`    | cancel (held)      | "Cancel my subscription"                           | `POST /myeduzz/v1/subscriptions/bulk-cancel`                 |
| `eduzz_list_products`          | read               | "How much is the course? Can I pay by Pix?"        | `GET /myeduzz/v1/products` (+ `/{id}/offers` for ≤3 matches) |

### Notes

- **No refunds.** Eduzz's public API has no refund endpoint (checked against the OpenAPI spec,
  Dec 2026), so there is no refund tool. `eduzz_get_purchase` reports the refund state (none,
  requested with date and reason, refunded) and days since payment, and tells the agent to hand
  the request to the team.
- **Purchases** are searched over the last 365 days by default (`days` up to 1825), 50 per page,
  at most 3 pages; the API filters by buyer email or CPF/CNPJ, and the tool checks the buyer again
  in code. The payment link (checkout, boleto or Pix) is returned only while the sale is unpaid.
- **Cancellation** is asynchronous on Eduzz's side (202). The tool refuses cancelled/finished
  subscriptions, asks which one when the buyer has several, and never replays the POST after a
  5xx or network failure (`OUTCOME_UNKNOWN`).

### Identity

- `eduzz_find_purchases` / `eduzz_get_subscription` are `customerData`: core runs them only for a
  verified buyer, and they search only that buyer's email (a different email is refused). Staff
  (playground) can search any email or CPF/CNPJ.
- `eduzz_get_purchase` opens a sale only for staff, the verified buyer who owns it, or when the
  email or phone the buyer typed matches it. A CPF/CNPJ never opens a sale on its own (it is
  printed on invoices and boletos): when given, it is checked in addition to the email/phone.
- `eduzz_get_subscription` accepts a subscription number from an unverified buyer only with a
  matching email or phone. The two writes (`eduzz_send_card_update_email`,
  `eduzz_cancel_subscription`) run only for staff or the verified buyer who is the subscriber; a
  typed email, phone or number is never enough to change a subscription.
- CPF/CNPJ, phones and address are used for matching but never returned.

## mcp/ dependencies

`mcp/` declares `@modelcontextprotocol/sdk`, `zod` and `@hay/plugin-sdk`. The runtime does not
install them: run `npm install --omit=dev` in `mcp/` at build/pack time (`hay plugin pack` inlines
them). See `.claude/skills/build-plugin/reference/anti-patterns.md`, "The mcp/ dependency gap".

## Tests

`npm test` (vitest, `mcp/tests/`): fetch-stubbed flows per tool (happy paths, identity refusals,
not found, auth failure, 403 scope, 429/5xx, cancel never replayed) and the tool-risk/i18n
completeness check.
