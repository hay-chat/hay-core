# VTEX plugin

Connects a VTEX store to Hay so the agent can find a customer's orders by order number, email or
CPF/CNPJ, read invoices (nota fiscal) and tracking, start a cancellation, log a note on the order,
and answer product and stock questions.

## How it connects

Three settings, plus one advanced:

| Field         | What                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `accountName` | Bare VTEX account name (`mystore` for `mystore.myvtex.com`). A pasted URL is refused with the name to enter.                          |
| `appKey`      | Application key (`X-VTEX-API-AppKey`).                                                                                                |
| `appToken`    | Application token (`X-VTEX-API-AppToken`), `encrypted`.                                                                               |
| `environment` | Advanced. `vtexcommercestable` (default, `https://{account}.vtexcommercestable.com.br`) or `myvtex` (`https://{account}.myvtex.com`). |

`network.egress` allows exactly `{accountName}.vtexcommercestable.com.br` and
`{accountName}.myvtex.com` (`fromConfig` + `suffix`, as zendesk/shopify do for their merchant
hosts). Hay verifies the pair with `GET /api/oms/pvt/orders?per_page=1` on save.

Auth: https://developers.vtex.com/docs/guides/api-authentication-using-api-keys

## License Manager resources the app key needs

Create a custom role (Account settings → Roles) with these resources and attach it to the app key.

| Product         | Category                          | Resource                      | Used by                                                                |
| --------------- | --------------------------------- | ----------------------------- | ---------------------------------------------------------------------- |
| OMS             | OMS access                        | View order                    | every order tool                                                       |
| OMS             | OMS access                        | List Orders                   | `vtex_find_customer`, `vtex_list_customer_orders`, connection check    |
| OMS             | OMS access                        | Cancel order                  | `vtex_cancel_order`                                                    |
| Checkout        | CheckoutResources                 | Orders Full Access            | `vtex_add_order_note` (VTEX has no narrower resource for interactions) |
| Dynamic Storage | Dynamic storage generic resources | Read only documents           | customer lookup (CL), real email behind order email aliases            |
| Logistics       | Logistics access                  | Logistics inventory read only | `vtex_check_inventory`                                                 |

`vtex_search_products` uses the public Search API and needs no resource. Source: the "Permissions"
section of each endpoint in the official OpenAPI specs (github.com/vtex/openapi-schemas).

## Tools

| Tool                        | Risk               | What it does                                                                                                                                                                                                                         |
| --------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `vtex_find_customer`        | read, customerData | Email or CPF/CNPJ → CL profile (document masked) + 5 recent orders                                                                                                                                                                   |
| `vtex_list_customer_orders` | read, customerData | Paged order list by email or CPF/CNPJ (OMS fulltext `q`, hits filtered to the customer), newest first                                                                                                                                                               |
| `vtex_get_order`            | read               | Order by number (`1234567890123-01`, sequence `501456` → `seq501456`, or checkout number → order group) with items, payments (boleto/Pix link), address, delivery promise, invoices + tracking, return invoices and `supportSummary` |
| `vtex_get_order_tracking`   | read               | Invoices, carrier, tracking number/link, last carrier event, stale flag, delivery estimate                                                                                                                                           |
| `vtex_cancel_order`         | write: `cancel`    | Refuses invoiced, cancelled, incomplete and already-requested orders; `POST …/cancel` with the reason, then re-reads the status (`CANCELLED` / `CANCELLATION_REQUESTED` / `SUBMITTED`)                                               |
| `vtex_add_order_note`       | write: `note`      | `POST …/interactions` (internal order log)                                                                                                                                                                                           |
| `vtex_search_products`      | read               | Products by words / SKU id / RefId / EAN with SKUs, price, list price, storefront availability                                                                                                                                       |
| `vtex_check_inventory`      | read               | Per-warehouse available stock (total − reserved) for a SKU; resolves RefId/EAN/name, lists candidates when several SKUs match                                                                                                        |

Order access: staff see any order; a verified customer sees their own; anyone else must give the
email or phone on the order. A CPF/CNPJ never opens an order on its own: when given, it must match
as well. Customer order lists open each OMS fulltext hit and keep only orders whose email, CPF/CNPJ
or CL profile id is the customer's (fulltext also matches names), so they need the Master Data
permission too. VTEX usually stores a Conversation Tracker alias
(`…@ct.vtex.com.br`) as the order email, so the real email is read from the CL profile
(`userId = clientProfileData.userProfileId`).

Deliberately absent: refunds and return invoices (VTEX refunds through order changes or an `Input`
invoice, a merchant back-office step), order modifications, address changes after checkout,
catalog writes and store-wide order browsing.

## Build & test

```bash
npm run build --workspace=plugins/core/vtex   # tsc for src/
npm test      --workspace=plugins/core/vtex   # vitest: mocked-fetch tool tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod`); `scripts/build-plugins.sh`
runs `npm install` inside it at build time.

## Assumptions to verify against a live store

- Stores on VTEX's PII data architecture use different order endpoints
  (`/api/orders/pvt/document/{orderId}`); this plugin targets the standard OMS API.
- After `POST …/cancel`, the order status can take a moment to change; the tool reports
  `SUBMITTED` with the current status when it has not changed yet.
- The `myvtex` host serves the same API paths as `vtexcommercestable` (common in VTEX docs, not
  listed in the OpenAPI server variables).
- Status labels for statuses outside the OMS `f_status` filter list come from VTEX's order flow
  help page.
