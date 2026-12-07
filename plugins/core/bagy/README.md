# Bagy plugin

Connects a [Bagy](https://bagy.com.br/) store (Brazilian e-commerce platform for small stores, part
of LWSA) so the agent can find a customer and their orders, explain an order's status, items,
payment and tracking, answer product price and stock questions, and cancel orders that have not
left the store (held for approval).

API reference: <https://developers.bagy.com.br/> (one page; anchors `#autorizacao`,
`#apis-de-pedidos`, `#dados-completo-do-pedido-get`, `#cancelar-pedido-put`, `#api-de-clientes`,
`#api-de-produtos`, `#apis-de-variacao-de-produtos`).

Bagy's current API is the store `web_api` of LWSA's commerce platform (the same API the Tray plugin
uses): per-store hosts, an `access_token` query parameter, partner-app keys and a per-store
authorization `code`. It is **not** a Bearer API key: the docs describe no such key.

## How it connects

1. Hay.chat is a Bagy partner app (accreditation through <https://bagy.com.br/seja-parceiro>, then
   app registration and homologation on Bagy's shared test store). Its **consumer key** and
   **consumer secret** are set on the server as `BAGY_CLIENT_ID` and `BAGY_CLIENT_SECRET` (managed
   config fields `consumerKey` / `consumerSecret`, advanced).
2. The merchant installs the Hay.chat app in their store admin (**Meus aplicativos → Instalar
   novos aplicativos**), then opens it (**Acessar**) and copies the `code` shown.
3. In Hay.chat they paste their store's **platform address** (`https://<loja>.commercesuite.com.br`)
   and the **authorization code**.
4. The worker (`src/bagy-auth.ts`) POSTs `consumer_key`, `consumer_secret` and `code`
   (form-encoded) to `{store}/web_api/auth` and gets an access token, a refresh token, their expiry
   dates (Brasília time) and the store id. It checks them with `GET /info` and keeps them in
   `ctx.state` (capability `state`; encrypted at rest by core), keyed to the store address + code.
5. On every start, and every minute while it runs (`startTokenKeeper`), the worker reuses the
   stored access token while valid, else refreshes it (`GET /web_api/auth?refresh_token=…`), else
   exchanges the code again, and saves the result. Only the worker renews tokens. The MCP server
   gets the API address and access token through an env function, and the SDK restarts it when the
   token changes.

Core's generic OAuth2 flow cannot run this: the authorize page and token endpoint are on each
store's own host and use `consumer_key` / `callback` / GET refresh instead of the OAuth names.
Hence the pasted code.

### Why only `*.commercesuite.com.br`

Step 4 sends Hay.chat's partner `consumer_secret`, the same for every store, to the store's API
host. A host on the merchant's own domain is DNS the merchant controls, so the worker only accepts
a store address on a host the platform runs (`isBagyHosted`, `BAGY_HOST_SUFFIX`), and egress and
credential hosts are declared as `{ "fromConfig": "storeUrl", "suffix": ".commercesuite.com.br" }`.
Bagy's docs show `https://bagyparceiros.commercesuite.com.br/web_api` and
`https://<store id>.commercesuite.com.br` in their examples. Unverified against a live store: that
every Bagy store answers the API on a `commercesuite.com.br` address.

### Settings

| Field            | Meaning                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `storeUrl`       | Platform address (`https://loja.commercesuite.com.br`), optionally `…/web_api` |
| `authCode`       | The code from Meus aplicativos → Hay.chat → Acessar (secret)               |
| `consumerKey`    | Hay.chat's Bagy app key (server env `BAGY_CLIENT_ID`, advanced)            |
| `consumerSecret` | Hay.chat's Bagy app secret (server env `BAGY_CLIENT_SECRET`, advanced)     |

## Tools

| Tool                        | Risk                 | What it does / rule |
| --------------------------- | -------------------- | ------------------- |
| `bagy_find_customer`        | read (customer data) | Email (exact) or CPF/CNPJ (digits must match) → profile (CPF/CNPJ masked) + 5 most recent orders. Staff search anyone; a verified customer only themselves; unverified callers are refused before any request. No phone search in the API |
| `bagy_list_customer_orders` | read (customer data) | Same lookup, 10 orders per page, newest first (`customer_id` filter, `sort=id_desc`). Rows of any other customer are dropped |
| `bagy_get_order`            | read                 | `GET /orders/{n}/complete` (the order id is the number the shopper sees): items, totals, payment (paid?, payment link when unpaid), shipping and tracking, delivery address, a tracking sentence and `supportSummary`. Opens for staff, the verified customer of record, or a matching email/phone; a CPF/CNPJ is checked in addition, never instead. The internal `store_note` is never returned |
| `bagy_cancel_order`         | cancel (held)        | `PUT /orders/cancel/{n}`. Only staff or the verified customer of record (a typed email/phone/CPF is never enough). Refused once the order is cancelled, closed, has a tracking code or shipping date, or its status reads shipped/delivered. Paid orders need `confirm_paid_cancellation`; never claims a refund |
| `bagy_search_products`      | read                 | `name`, plus `reference` and `ean` for code-like terms; hides products not shown in the storefront; for the first 3 matches with variants, each variant's options, price and stock (`option` narrows, e.g. "azul 38"). Cost prices are never returned |

## API quirks handled in `mcp/lib/client.js`

- The token goes in the `access_token` query parameter. Error bodies echo the request URL, token
  included, so only `name` / `message` / `causes` are passed on, with any token masked.
- Lists wrap rows (`{ Orders: [{ Order: {…} }] }`) and can answer 404 "No records found" for an
  empty result; `bagyList` reads that as an empty page.
- 401 → `AUTH_FAILED` (the worker renews the token; this process never does). 429 retried with
  `Retry-After` or backoff; 5xx and network errors replayed for GET only (a cancel may have gone
  through → `OUTCOME_UNKNOWN`). Every request has a 30 s timeout.
- Limits: 180 requests/minute, 10,000/day per store (50,000 for corporate stores).

## Build & test

```bash
npm run build --workspace=plugins/core/bagy   # tsc for src/
npm test      --workspace=plugins/core/bagy   # vitest: mocked-fetch tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

Not yet verified against a live store: the store host suffix above, whether the `name` product
filter is a partial match, whether a refresh rotates the refresh token, and whether
`PUT /orders/cancel` touches the payment.
