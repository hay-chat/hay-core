# Wake Commerce plugin

Connects a [Wake Commerce](https://wake.tech) store (formerly Fbits, part of LWSA) to Hay so the
agent can find the customer, list their orders, explain an order's status, items, payment,
tracking and nota fiscal, and search products with price and stock. **Read-only.**

API reference: <https://wakecommerce.readme.io/> ("API Pública" guides and the "Wake Commerce
API" OpenAPI reference). Server: `https://api.fbits.net`.

## How it connects

The merchant creates a token in the Wake admin: **Configurações → Integrações → Tokens →
Adicionar Token**, ticking the resources it may read
(<https://wakecommerce.readme.io/docs/autenticacao-e-criacao-do-token>). The plugin needs read
access to orders (Pedidos, incl. status and tracking), customers (Usuários), products (Produtos)
and, for payment method names, Formas de Pagamento. The token is the plugin's secret setting
`apiToken`; it does not expire.

Every request carries:

```
Authorization: Basic <token>
```

The token goes in as-is (not base64 of `user:password`). The OpenAPI security scheme is an
`Authorization` header with `x-bearer-format: basic`. `onValidateAuth` calls
`GET /situacoesPedido`, which every order tool also reads.

### Rate limits

120 requests per minute **per endpoint group** (Pedidos, Produtos, Usuários…). Past it Wake
answers 429 with `Retry-After`, and after 5 requests over the limit it **blocks the token for one
hour** (<https://wakecommerce.readme.io/docs/limite-de-requisicoes>). The client retries a 429 at
most once, and only when `Retry-After` is 5 seconds or less; otherwise the tool returns
`RATE_LIMITED`. 5xx and network errors are retried twice (GET only; the plugin sends nothing else).

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `wake_get_order` | read | Order by number, gated on the shopper's email or phone (or a verified customer); a CPF/CNPJ is checked in addition, never instead. Status (store's own name), items with options, BRL totals, payments (method, installments, card brand; boleto link / Pix code while unpaid), shipping method, delivery address, tracking + nota fiscal, public notes, status history, `supportSummary` |
| `wake_get_order_tracking` | read | Same gate. Carrier, tracking code and link, shipped/delivered/estimated dates, nota fiscal (number, series, access key, link) |
| `wake_find_customer` | read (customerData) | Verified customer's account by email: name, phones, masked CPF/CNPJ, person/company, blocked/approved flags, 5 recent orders |
| `wake_list_customer_orders` | read (customerData) | Verified customer's orders by email, newest first |
| `wake_search_products` | read | Exact SKU, or name words → products grouped with their variants: price, list price, stock across distribution centres, pre-order, link |

Endpoints used (all GET): `/pedidos/{id}`, `/pedidos?listaPedidosIds=`,
`/pedidos/{id}/historicoSituacao`, `/pedidos/{id}/rastreamento?camposAdicionais=DataEstimadaEntrega`,
`/situacoesPedido`, `/formasPagamento`, `/usuarios/email/{email}`, `/usuarios/{email}/pedidos`,
`/produtos/{sku}?tipoIdentificador=Sku&camposAdicionais=Estoque`,
`/produtos?somenteValidos=true&camposAdicionais=Estoque&produtoVarianteIdDe=`.

Never returned: card numbers, card tokens or CVVs, internal order notes (`publica: false`) and who
wrote notes, cost price (`precoCusto`), the customer's RG and birth date, custom registration
fields (`listaInformacaoCadastral`), the NF-e XML.

Not exposed on purpose: status changes (status ids are defined by each store, so there is no
safe "cancelled" id to set), refunds (the "Estorna total ou parcial de um pedido" endpoint), tracking updates, address changes,
order notes, catalog edits.

## API facts and limits encoded in the tools

- An order's path id is the number the shopper sees (`pedidoId`).
- Order statuses are named by each store (`GET /situacoesPedido`), so `supportSummary` decides
  paid / dispatched / delivered from `dataPagamento` and the tracking rows, and reads the status
  name only for "cancel". Wake fills unset dates with `0001-01-01`, which is treated as empty.
- "Not found" is HTTP 404 or a 422 with Wake code 1509, 15012 or 15141.
- `/usuarios/{email}/pedidos` returns only order ids; the newest (highest) ids are fetched in one
  `GET /pedidos?listaPedidosIds=` call, and rows whose buyer email differs are dropped.
- Customers can also be found by CPF/CNPJ in Wake, but a CPF is not proof of identity, so the
  customer tools only look up the verified customer's email.
- There is no product name search in the public API, so a name query scans the first 200 catalog
  variants with the documented cursor and says so when the catalog is larger. (The Storefront
  GraphQL API has a real search but needs a separate token; not used.)
- The rastreamento reference documents one object per order; a list is accepted too.

## Unverified

- The exact names of the token permission checkboxes in the Wake admin.
- Whether a token without a permission answers 401 or 403 (both are mapped).
- Whether `/pedidos/{id}/rastreamento` answers 404, 422 or an empty body for an order with no
  tracking yet (all are handled as "no tracking").

## Dependencies

`mcp/` declares `@modelcontextprotocol/sdk`, `zod` and `@hay/plugin-sdk`; it uses native `fetch`.
Install them inside `mcp/` (`npm install --omit=dev`) before running the server; the plugin
build does not install them (see the build-plugin skill, "The mcp/ dependency gap").

## Tests and build

```bash
# from the repo root
npm run build --workspace=plugins/core/wake
npm run test  --workspace=plugins/core/wake
```
