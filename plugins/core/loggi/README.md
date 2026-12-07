# Loggi (Hay.chat plugin)

Read-only tools for [Loggi](https://www.loggi.com), the Brazilian carrier:
track a parcel by its tracking code and quote Loggi shipping. Archetype A: a
local stdio MCP server in `mcp/` calls the Loggi REST API.

## Connect (integrator model)

Loggi's docs tell integrators never to collect a merchant's own `client_id` /
`client_secret`. Instead:

1. Hay.chat holds one set of Loggi **integrator credentials** (OAuth2 client
   credentials), set on the server as `LOGGI_CLIENT_ID` and `LOGGI_CLIENT_SECRET`
   (config fields `clientId` / `clientSecret`, advanced, env fallback).
2. Each merchant gets an **integration code** from Loggi and pastes it into
   `integrationCode` (encrypted, the `apiKey` auth method).
3. The handshake `POST /v1/integrator/activate?integration_code=…&active=true`
   (authorised with Hay.chat's token) links them and returns the merchant's
   `companyId`, used in every company-scoped path.

| Field                                                       | What it is                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| Integration code                                            | From Loggi, links the merchant's account to Hay.chat. Encrypted.   |
| Ship-from CEP / street / city / state                       | The store's address; quotes need all four. Optional.               |
| Stale tracking (days)                                       | Days without movement before a parcel counts as stuck. Advanced.   |
| Integrator client ID / secret                               | Hay.chat's, from `LOGGI_CLIENT_ID` / `LOGGI_CLIENT_SECRET`. Advanced. |

`onValidateAuth` gets a token and runs the handshake. `onDisable` does not
switch the integration off at Loggi, because it also runs when an idle worker
stops.

The access token lives for minutes (`expiresIn`, "300" in Loggi's example).
`mcp/lib/client.js` fetches it, caches it in memory until shortly before it
expires, fetches a new one once on a 401, and never logs or returns it. The
`companyId` from the handshake is cached for the life of the MCP process.

## Tools

Both tools only read (`mcp/tool-risk.js`).

| Tool                   | What it does |
| ---------------------- | ------------ |
| `loggi_track_package`  | Tracks a code: `status` (label_created, in_transit, awaiting_pickup, delivered, delivery_failed, returned, cancelled, lost, damaged, held, needs_store_action, exception), Loggi's `statusLabel` / `statusDescription`, `location` (city/state), `updatedAt`, `expectedDelivery` (`promisedDate`), `deliveredAt`, `actionRequired`, `pickupAgency` (Correios agency), `events` (newest first, up to 20), `tracking` (stale flag), `summary`. Several parcels under one code come back as `packages`. |
| `loggi_quote_shipping` | Quotes one parcel (weight kg ≤ 30, sides cm ≤ 100, goods value) from the store's address to the customer's CEP + street + city + state. Options sorted by price with delivery days; cheapest/fastest in `summary`. |

- Customer-facing: tracking drops `deliveryInformation` (receiver name and
  document, proof-of-delivery links), `pickup_receipt` (driver, plate),
  `loggiKey` and `barcode`. Only the city/state Loggi infers per status is kept.
- The quote price is `totalAmount`: Loggi's charge to the store, taxes
  included. The base amount and tax breakdown are dropped. A merchant who does
  not want customers to see it leaves the ship-from address empty.
- Errors use the shared codes: `BAD_INPUT`, `PRECONDITION` (no ship-from
  address, parcel above Loggi's limits), `NOT_FOUND`, `AUTH_FAILED` (credentials
  or integration code), `SCOPE_MISSING` (403), `RATE_LIMITED`, `PROVIDER_DOWN`.
  Network errors, 429 and 5xx are retried once (every call is safe to replay).

Out of scope: shipments, labels, package update/cancel, the tracking webhook,
Loggi Pontos.

## Loggi API notes

Verified against the OpenAPI documents on https://docs.api.loggi.com:

- Servers `https://api.loggi.com` and `https://stg.api.loggi.com` (staging, unused).
- `POST /v2/oauth2/token` body `{ client_id, client_secret }` → `{ idToken, expiresIn }` (reference/authenticatev2; v1 `/oauth2/token` is deprecated).
- `POST /v1/integrator/activate?integration_code=&active=` → `{ companyId }` (reference/createintegratorcompany).
- `GET /v1/companies/{company_id}/packages/{tracking_code}/tracking` → `{ packages: [...] }` (reference/trackpackagetrackingcode); status codes 1–31 in reference/trackingapi.
- `POST /v1/companies/{company_id}/quotations` (reference/quote): `shipFrom` / `shipTo` as `correios { logradouro, numero?, cep, cidade, uf }`, `packages [{ weightG ≤ 30000, lengthCm/widthCm/heightCm ≤ 100, goodsValue (Google Money) }]` → `packagesQuotations[].quotations[] { price.totalAmount, sloInDays, freightType, freightTypeLabel, pickupType }`.
- Errors `{ code, message, details }` with gRPC codes; the token endpoint answers 400 as `application/problem+json`.

Not verified (marked `TODO(verify)` or handled both ways): the `Authorization`
value (sent as `Bearer <idToken>`; the docs declare an OAuth2 scheme but show
no header); whether a wrong client secret answers 400 or 401 (both map to
`AUTH_FAILED`); `packagesQuotations` is an object in the schema and an array in
the examples (both read); whether repeating the activate handshake has any side
effect beyond setting the flag again. No rate limit is documented.

## Dependencies

`mcp/package.json` declares `@modelcontextprotocol/sdk`, `zod` and
`@hay/plugin-sdk`; `scripts/build-plugins.sh` runs `npm install` in `mcp/`.

## Develop

```bash
npm run build --workspace=plugins/core/loggi
npm run test --workspace=plugins/core/loggi
```
