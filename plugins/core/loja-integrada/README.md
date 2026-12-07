# Loja Integrada plugin

Connects a [Loja Integrada](https://lojaintegrada.com.br) store to Hay so the agent can find a
customer's orders (by number, email or CPF/CNPJ), explain the order status, payment and shipping,
share tracking codes (with carrier events for Enviali labels), look up products and stock, and
cancel or flag for cancellation an order that has not shipped.

API reference: <https://api-docs.lojaintegrada.com.br/> (OpenAPI document
`/openapi/API-Loja-Integrada.json`). The older Apiary docs (`lojaintegrada.docs.apiary.io`) are
marked "Versão descontinuada" and point to the new site.

## How it connects

Every request carries both keys in one header, against `https://api.awsli.com.br`:

```
Authorization: chave_api <store API key> aplicacao <application key>
```

| Key | Whose | Where it lives |
| --- | --- | --- |
| **Chave de API** (store API key) | The merchant's | Plugin setting `apiKey` (encrypted). Loja Integrada panel → **Configurações → Chave para API → Cadastrar nova chave**. Paid plans only. |
| **Chave de aplicação** (application key) | The integrator's (Hay.chat) | Host env `LOJA_INTEGRADA_APP_KEY`, surfaced as the managed, advanced setting `appKey`. Self-hosters with their own key can fill the field. |

Neither key expires, so there is no refresh step. `onValidateAuth` calls
`GET /v1/pedido/search?limit=1` with both keys.

### Getting the application key

Loja Integrada issues it to integrators for free through a form
(<https://f.nativeforms.com/solicitaco-atualizacao-chave-aplicacao>, linked from the help article
"Como obter a chave de aplicação para integrar com a Loja Integrada"). The form asks for the
company, the system name, the integration's purpose, the technical contact and **every IP address
requests will come from**. Approval takes 5 to 10 business days and the key arrives by email.
The key only works from those IPs: changing egress IPs means re-submitting the form.

The API also accepts a per-store **Personal Token** (`Authorization: Basic <token>`), generated
only by the store owner, for stores that build their own integration. This plugin does not use it.

### Rate limits

100 requests/minute per store, 3,000 per application, 1,200 per IP (HTTP 429 with codes 633, 533,
133). The client retries 429 for any method and 5xx/network errors for GETs only.

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `loja_integrada_get_order` | read | Order by number, gated on the shopper's email or phone (or a verified customer); a CPF/CNPJ is checked in addition, never instead: status and meaning, items, BRL totals, payments, shipments with tracking, status history, `supportSummary` |
| `loja_integrada_get_order_tracking` | read | Shipments of an order: method, delivery days, tracking code, Enviali carrier events |
| `loja_integrada_find_customer` | read (customerData) | Account by email: name, phones, masked CPF/CNPJ, addresses, group, 5 recent orders |
| `loja_integrada_list_customer_orders` | read (customerData) | Orders by email, newest first |
| `loja_integrada_search_products` | read | Name or exact SKU → price, promotional price, stock, ships-in days |
| `loja_integrada_get_product` | read | Product by id or SKU with description and every variant's SKU, price and stock |
| `loja_integrada_cancel_order` | cancel (held) | Sets `pedido_cancelado` only before dispatch (no tracking code, status not invoiced/shipped/ready for pickup); paid orders need `confirm_paid_cancellation`. Moves no money |
| `loja_integrada_request_cancellation` | other_write | Sets `cancelamento_solicitado` so the store team decides; refused once shipped |

Not exposed on purpose: other status changes (`pedido_pago`, `pagamento_devolvido`, `pedido_enviado`
… are set by the payment provider or the warehouse), tracking-code updates (`PUT /v1/pedido_envio`),
order creation, coupons and catalog edits.

## API facts and limits encoded in the tools

- An order's path id is its number (`GET /v1/pedido/{numero}`).
- Customers can only be searched by email (`GET /v1/cliente/search?cliente_email=`). There is no
  documented CPF or phone filter. A CPF never proves ownership on its own (it is printed on invoices
  and boletos): it is only checked in addition to the email or phone on the order.
- `GET /v1/pedido/search` has no sort; a customer's newest orders come from reading the last page.
  `cliente_id` is not a documented filter, so each row's `cliente` URI is checked against the
  customer and other customers' rows are dropped.
- There is no product name search (only `sku`, `ativo`, date filters), so a name query scans the
  first 200 active products and says so when the catalog is larger.
- Carrier events come from `GET /enviali/v2/postage/tracking/{code}`, which only knows Enviali
  labels; other codes are returned for the customer to check on the carrier's site.
- The API has no refund endpoint. Cancelling never claims money was returned.

## Tests and build

```bash
# from the repo root
npm run build --workspace=plugins/core/loja-integrada
npm run test  --workspace=plugins/core/loja-integrada   # vitest: mocked-fetch tool tests + stdio list-tools
```

`mcp/` is plain CommonJS on native `fetch`; its only dependencies are `@modelcontextprotocol/sdk`,
`zod` and `@hay/plugin-sdk`. `mcp/node_modules` is gitignored: run `npm install --omit=dev` in
`mcp/` (or the repo's plugin build script) before starting the server outside the monorepo.

## To verify against a live store

- The JSON shape of 4xx error bodies is not documented; the client reads `error_message`,
  `mensagem`, `message` or `error` and falls back to the raw text.
- `PUT /v1/situacao/pedido/{numero}` is documented with `pedido_enviado`; setting
  `pedido_cancelado` and `cancelamento_solicitado` uses the same documented call and codes.
- Whether `limit=50` is honoured on `/v1/produto` (documented on order search only).
