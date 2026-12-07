# Olist ERP plugin (formerly Tiny ERP)

Connects an Olist ERP account (the Brazilian SMB ERP still widely called "Tiny") so the agent can
find a customer's orders, give order status, invoice (nota fiscal) and tracking, check product
prices and stock, look up and update the customer's registration, and leave internal notes on
orders. It talks to API v3 (`https://api.tiny.com.br/public-api/v3`) through the bundled MCP
server in `mcp/`.

Docs used: <https://api-docs.erp.olist.com> (auth, rate limits, app creation) and the v3 OpenAPI
spec, <https://erp.olist.com/public-api/v3/swagger/swagger-mintlify.json>, for every endpoint and
field. Plan limits and app setup: <https://ajuda.olist.com/hubs-e-plataformas-via-api/aplicativos-api-v3-configuracoes-e-utilizacao>.

## How it connects

API v3 only accepts OAuth2 (Keycloak at `accounts.tiny.com.br`, scope `openid`). Olist only offers
**private apps** for v3 today: there is no app store install, so each merchant creates the app in
their own account and gives Hay.chat its keys.

1. In Olist ERP: **Configurações → aba Geral → Aplicativos → + novo aplicativo**.
2. Redirect URL: Hay.chat's OAuth callback, `${API_URL}/oauth/callback`.
3. Permissions: "Leitura" on the orders (pedidos), invoices (notas fiscais), contacts, products and
   stock modules; "Incluir e editar" on orders and contacts for the two write tools. (Exact module
   labels in the app screen are unverified.)
4. Save, reopen the app and copy the **Client ID** and **Client Secret** into the plugin settings,
   then click **Connect with Olist ERP** and log in to the ERP.

Access tokens last 4 hours and refresh tokens 1 day; core's refresh job renews them at 80% of their
lifetime. The worker pulls the fresh token before each request, but `startLocalStdio` passes env
only at spawn, so `src/mcp-process.ts` runs the MCP server itself (registered with
`ctx.mcp.startLocal`) and respawns it when the token changes.

Self-hosters with a single account can set `OLIST_ERP_CLIENT_ID` / `OLIST_ERP_CLIENT_SECRET`.

The legacy v2 API (`api2/*.php` with a static token) still answers but gets no updates; it is not
used.

### Settings

| Field               | Default | Meaning                                                  |
| ------------------- | ------- | -------------------------------------------------------- |
| `clientId`          | —       | Client ID of the merchant's Olist ERP app                |
| `clientSecret`      | —       | Client Secret of the same app (encrypted)                |
| `staleTrackingDays` | `5`     | Advanced. A shipped order not delivered after this is stuck |

## Tools

| Tool                            | Risk              | What it does                                                                                                    |
| ------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `olisterp_find_customer_orders` | read (customer)   | Verified customer's orders by CPF/CNPJ, or email / mobile through their contact; newest first, max 10           |
| `olisterp_get_order`            | read              | By ERP number, e-commerce/marketplace number or id: status, items, totals, payment, tracking, invoice + DANFE link, stale flag |
| `olisterp_get_invoice`          | read              | Nota fiscal by number or order reference: status, series, access key, DANFE link once authorized, tracking      |
| `olisterp_search_products`      | read              | Active products by GTIN, SKU or name, with price, promotional price and available stock (max 5)                 |
| `olisterp_find_contact`         | read (customer)   | The verified customer's registration (CPF/CNPJ masked)                                                          |
| `olisterp_add_order_note`       | write `note`      | Appends a stamped line to `observacoesInternas`, optional marker                                                |
| `olisterp_update_contact`       | write `customer_update` | Changes the verified customer's email, phones or address; never touches existing orders                   |

Order and invoice reads need the verified customer, or the email/phone the shopper gave matching
the record (`@hay/plugin-sdk/identity`). Out of scope on purpose: cancelling, changing status or
items, issuing or cancelling invoices, stock changes (they post stock, accounts and SEFAZ events).

## Build & test

```bash
npm run build --workspace=plugins/core/olist-erp   # tsc for src/
npm test      --workspace=plugins/core/olist-erp   # vitest: mocked-fetch tool tests, stdio list-tools, respawn on token change
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod`, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Assumptions to verify against a live account

Checked against the docs and the OpenAPI spec; no account was available to make a real call. Each
is marked `TODO(verify)` in the code.

- `PUT /pedidos/{id}` and `PUT /contatos/{id}`: whether omitted fields are kept. The tools send the
  other editable order fields back unchanged, and the contact's name, person type and whole address,
  so either behaviour is safe for those fields.
- `cpfCnpj` and `celular` searches accept digits only (the tools send digits).
- Dates such as `dataEnvio` are ISO (`2024-01-01 10:00:00`), as the spec's examples show. Only the
  stale flag depends on it.
- List endpoints answer 404 when nothing matches (handled as an empty list, as is an empty `itens`).
- The 1-day refresh token is renewed by each refresh. If it is an absolute session limit instead,
  merchants would have to reconnect daily.
