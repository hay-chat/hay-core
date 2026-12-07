# Tray plugin

Connects a [Tray](https://www.tray.com.br/) (Tray Commerce) store so the agent can find a
customer's orders by number, email or CPF/CNPJ, track shipments, cancel orders that have not left
the store, move orders between the merchant's statuses, add internal notes, and answer product and
stock questions.

API reference: <https://developers.tray.com.br/> (one page; anchors `#autorizacao`,
`#apis-de-pedidos`, `#api-de-clientes`, `#api-de-produtos`, `#apis-de-variacao-de-produtos`,
`#api-de-status-do-pedido`).

## How it connects

Tray has no shared API host: every store answers on its own host under `/web_api`, and access is
granted per store by an authorization `code`.

1. Hay.chat is a Tray partner app. Its **consumer key** and **consumer secret** are set on the
   server as `TRAY_CLIENT_ID` and `TRAY_CLIENT_SECRET` (managed config fields `consumerKey` /
   `consumerSecret`, advanced).
2. The merchant installs the Hay.chat app in their store admin (**Meus aplicativos → Instalar
   novos aplicativos**), then opens it (**Acessar**) and copies the `code` shown.
3. In Hay.chat they paste their store's **Tray address** (`https://<loja>.commercesuite.com.br`)
   and the **authorization code**.
4. The worker (`src/tray-auth.ts`) POSTs `consumer_key`, `consumer_secret` and `code`
   (form-encoded) to `{store}/web_api/auth` and gets an access token (about 3 hours), a refresh
   token (about 30 days), their expiry dates (Brasília time) and the store id. It checks them with
   `GET /info` and keeps them in `ctx.state` (capability `state`; encrypted at rest by core),
   keyed to the store address + code.
5. On every start, and every minute while it runs (`startTokenKeeper`), the worker reuses the
   stored access token while valid, else refreshes it (`GET /web_api/auth?refresh_token=…`), else
   exchanges the code again, and saves the result. Only the worker renews tokens, so a rotated
   refresh token is never lost. The MCP server gets the API address and access token through an
   env function, and the SDK restarts it when the token changes.

Core's generic OAuth2 flow cannot run Tray's: the authorize page and token endpoint are on each
store's own domain and use `consumer_key` / `callback` / GET refresh instead of the OAuth names.
Hence the pasted code.

### Why only `*.commercesuite.com.br`

Step 4 sends Hay.chat's partner `consumer_secret`, the same for every store, to the store's API
host. A host on the merchant's own domain is DNS the merchant controls, so it could be pointed at a
server that keeps the secret. The worker therefore only accepts a store address on a host Tray runs
(`isTrayHosted`, `TRAY_HOST_SUFFIX` in `src/tray-auth.ts`), and egress and credential hosts are
declared as `{ "fromConfig": "storeUrl", "suffix": ".commercesuite.com.br" }`, so core's proxy
refuses any other host too. Unverified against a live store: that every Tray store, including
one on its own domain, answers the API on its `commercesuite.com.br` address. A core callback
route receiving `api_address` from Tray would not lift this restriction on its own: that value
arrives through the browser and still names the merchant's domain.

### Settings

| Field            | Meaning                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| `storeUrl`       | Tray address (`https://loja.commercesuite.com.br`), optionally `…/web_api` |
| `authCode`       | The code from Meus aplicativos → Hay.chat → Acessar (secret)             |
| `consumerKey`    | Hay.chat's Tray app key (server env `TRAY_CLIENT_ID`, advanced)          |
| `consumerSecret` | Hay.chat's Tray app secret (server env `TRAY_CLIENT_SECRET`, advanced)   |

## Tools

| Tool                        | Risk                 | What it does / rule                                                                                                                                                                                                                       |
| --------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tray_find_customer`        | read (customer data) | Email (exact) or CPF/CNPJ (with or without punctuation, digits must match) → profile + 5 most recent orders. No phone search in Tray's API                                                                                                |
| `tray_list_customer_orders` | read (customer data) | Same lookup, 10 orders per page, newest first                                                                                                                                                                                             |
| `tray_get_order`            | read                 | `GET /orders/{n}/complete` (in Tray the order id is the number the shopper sees): items, totals, payment (paid?, payment link when unpaid), shipping, tracking, delivery address, `supportSummary`                                        |
| `tray_get_order_tracking`   | read                 | Carrier, tracking code + URL, shipping date, estimated delivery, delivered flag. Same identity check as `tray_get_order` (order numbers are sequential)                                                                                   |
| `tray_cancel_order`         | cancel               | Staff or verified owner only. `PUT /orders/cancel/{n}`. Refused once the order is cancelled, closed, has a tracking code or shipping date, or its status reads shipped/delivered. Paid orders need `confirm_paid_cancellation`; never claims a refund. Notes the reason |
| `tray_update_order_status`  | destructive          | Staff only (refused for any shopper, verified or not). Resolves the merchant's status name (accent/case-insensitive, unique partial match) from `GET /orders/statuses`, then `PUT /orders/{n}` `{Order:{status_id}}`. Refuses cancel statuses (use the cancel tool)                              |
| `tray_add_order_note`       | note                 | Staff or verified owner only. Appends a timestamped line to `store_note` (read first; PUT replaces the field)                                                                                                                                                           |
| `tray_search_products`      | read                 | `name`, plus `reference` and `ean` for code-like terms; hides products not shown in the storefront                                                                                                                                        |
| `tray_get_product`          | read                 | Product + variants (`GET /products/variants?product_id=`) with options, stock, price, running promotion; `option` narrows to e.g. "azul 38"                                                                                               |

Order reads check identity with `@hay/plugin-sdk/identity`: the verified customer core sends, or an
email/phone the shopper gives that matches the order's customer. Order writes (`tray_cancel_order`,
`tray_add_order_note`) are stricter: only staff or the verified customer of record, checked before
Tray is called; a typed email/phone never opens an order for changing it (`VERIFICATION_REQUIRED`).
Customer tools return only the verified customer's own record.

## API quirks handled in `mcp/lib/client.js`

- The token goes in the `access_token` query parameter.
- Lists wrap rows (`{ Orders: [{ Order: {…} }] }`) and can answer 404 "No records found" for an
  empty result; `trayList` reads that as an empty page.
- Writes are form-encoded with `["Order"]["field"]` keys, as in Tray's samples.
- 401 → `AUTH_FAILED` (the worker renews the token; this process never does). 429 retried with `Retry-After` or
  backoff; 5xx and network errors replayed for GET only (a write may have gone through →
  `OUTCOME_UNKNOWN`).
- Limits: 180 requests/minute, 10,000/day per store (50,000 for corporate stores).

## Build & test

```bash
npm run build --workspace=plugins/core/tray   # tsc for src/
npm test      --workspace=plugins/core/tray   # vitest: mocked-fetch tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

Not yet verified against a live store: whether the `name` product filter is a partial match,
the zone of the expiry dates, whether a refresh rotates the refresh token, whether the same `code`
can be exchanged again after its tokens expire, and whether `PUT /orders/cancel` touches the
payment.
