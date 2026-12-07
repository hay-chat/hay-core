# Bling plugin

Connects a [Bling](https://www.bling.com.br) account (Brazilian SMB ERP) to Hay. Bling collects the
sales orders of every channel a merchant sells on (their online store, Mercado Livre, Shopee,
Amazon…), issues the NF-e and tracks shipments, so the agent can answer: where is my order, which
store did it come from, send me my nota fiscal, do you have it in stock, and update my phone or
address.

Archetype A: a local MCP server (`mcp/`, CommonJS, native `fetch`) spawned over stdio by
`src/index.ts`. API: Bling API v3, `https://api.bling.com.br/Api/v3`.

## How it connects

OAuth 2.0 (authorization code) only: API v3 has no API key. Hay.chat registers one Bling app; the
merchant clicks **Connect with Bling** and approves it. Core stores the tokens and refreshes them:
access tokens last 6 hours (`expires_in: 21600`), refresh tokens 30 days. The connection test lists
one sales order (`GET /pedidos/vendas?limite=1`), the permission every order tool needs.

| Field               | Default | Meaning                                                             |
| ------------------- | ------- | ------------------------------------------------------------------- |
| `clientId`          | env     | `BLING_OAUTH_CLIENT_ID`, server only                                |
| `clientSecret`      | env     | `BLING_OAUTH_CLIENT_SECRET`, server only, encrypted                 |
| `staleTrackingDays` | `5`     | A shipped order not delivered after more days is flagged as stuck   |

### Server setup

1. Create a Bling account for Hay.chat's developer user and open **Central de Extensões → Área do
   Integrador → Criar aplicativo** (https://developer.bling.com.br/aplicativos).
2. Redirect URL: exactly `${API_URL}/oauth/callback`.
3. Scopes (fixed on the app; changing them later revokes every merchant's authorization): read
   **Pedidos de Venda** and write them (internal notes), read and write **Contatos**, read **Notas
   Fiscais (NF-e)**, **Produtos** (with stock), **Logísticas** (objetos), **Canais de venda** and
   **Situações**. The exact labels in the app form are not in the public docs; pick the matching ones.
4. Set `BLING_OAUTH_CLIENT_ID` and `BLING_OAUTH_CLIENT_SECRET` on the Hay server.
5. Listing the app publicly in Bling's Central de Extensões goes through Bling's review
   (homologação). Check with Bling which accounts can authorize the app before it is listed.

### Known gaps (need core / SDK changes)

- **Token endpoint authentication.** Bling's `/oauth/token` only accepts the client id and secret
  as HTTP Basic auth and refuses them in the body; core's code exchange and refresh send them in
  the form body. Tokens are JWTs only when the token request carries `enable-jwt: 1` (opaque tokens
  are deprecated). Core's OAuth needs a per-plugin option for both (e.g. `tokenEndpointAuth:
  "basic"` and `tokenRequestHeaders`), applied to the exchange and to refresh. Until then Connect
  fails at the code exchange.
- **Token rotation in a long-running worker.** The stdio MCP server receives the access token when
  it starts. Core refreshes it every ~4.8 h and the worker pulls the new one, but the running MCP
  server keeps the old one; a worker that stays busy past the token's 6 h (workers are recycled
  after at most 20 h) answers `AUTH_FAILED` until it restarts. Fix in the SDK: restart stdio servers
  when the pulled access token changes.

## Tools

One tool per support step, not per endpoint. All are prefixed `bling_`.

| Tool                            | Risk                         | What it does                                                                                                                                                        |
| ------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bling_find_customer_orders`    | read, customer data          | Email, phone or CPF/CNPJ → the customer's orders (max 10, newest first) with store/marketplace order number, status name and sales channel                        |
| `bling_get_order`               | read                         | Store or marketplace order number, Bling number or id → status, channel, marketplace buyer, items, totals, installments, carrier, delivery address, tracking codes, NF-e |
| `bling_track_order`             | read                         | Per package: service, tracking code, tracking status (posted, in transit, delivered, awaiting pickup, delayed…), carrier text, link, dates, `tracking.isStale`      |
| `bling_get_invoice`             | read                         | The order's NF-e, or an NF-e by number/series or 44-digit access key → state, number, series, key, total, DANFE/PDF link (only when authorized)                    |
| `bling_get_customer`            | read, customer data          | The verified customer's contact: name, emails, phones, main address, last 4 digits of the CPF/CNPJ                                                                  |
| `bling_search_products`         | read                         | Name, SKU or GTIN → active products with price and stock after reservations. Never the cost price                                                                  |
| `bling_add_order_note`          | write `note`                 | Appends a stamped line to the order's internal observations (`observacoesInternas`)                                                                                |
| `bling_update_customer_contact` | write `customer_update`      | Changes the verified customer's phone, mobile or main address. Not email, name or CPF/CNPJ; orders already placed keep their delivery address                      |

Ownership: an order or invoice is shown or changed only for staff, the verified customer whose
email or phone is on the Bling contact, or a shopper who typed the email, phone or CPF/CNPJ on it.
Customer-data tools run only for the verified customer and return only their records. There is no
store-wide order browsing. An order number that is not in Bling but looks like a marketplace order
(Mercado Livre, Shopee, Amazon…) gets the marketplace's after-sale route
(`@hay/plugin-sdk/marketplace-orders`).

Deliberately absent: cancelling orders, changing order status, issuing or cancelling NF-e, stock
movements and refunds. Bling's status changes run the merchant's own automations (stock, accounts,
marketplace sync), so they stay with the store team.

## Limits and errors

Bling allows 3 requests per second and 120,000 per day per account, shared with every other
integration on that account (https://developer.bling.com.br/limites); an IP with 300 failing
requests in 10 seconds is blocked for 10 minutes. The client sends one request at a time, at least
350 ms apart, retries a 429 (any method) and 5xx/network failures (GETs only) with backoff, and never
retries a write that may have gone through (`OUTCOME_UNKNOWN`). Status and channel names are cached
for the life of the MCP server.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next step, `BAD_INPUT` (including Bling's validation messages), `PRECONDITION` (identity, ambiguous
number), `AUTH_FAILED`, `SCOPE_MISSING`, `RATE_LIMITED`, `PROVIDER_DOWN`, `OUTCOME_UNKNOWN`.

## Unverified assumptions

Marked `TODO(verify)` in the code; check against a live account:

- An order's `loja.id` is the id `GET /canais-venda/{id}` takes (0 = typed into Bling).
- An order volume's `id` is the logistics object id for `GET /logisticas/objetos/{id}`. A 404 falls
  back to the volume's own service and tracking code.
- The format of the `telefone` filter on `GET /contatos` (national digits are sent).

## Development

```bash
# from the repo root
npm run build --workspace=plugins/core/bling
npm run test --workspace=plugins/core/bling
# mcp/ dependencies (not installed by the build; see the build-plugin skill, "mcp/ dependency gap")
cd plugins/core/bling/mcp && npm install --ignore-scripts
```

Docs: https://developer.bling.com.br/aplicativos (OAuth), https://developer.bling.com.br/migracao-jwt
(JWT), https://developer.bling.com.br/limites (limits), https://developer.bling.com.br/referencia
(OpenAPI reference).
