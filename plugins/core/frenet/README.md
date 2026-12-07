# Frenet (Hay.chat plugin)

Read-only shipping tools for [Frenet](https://www.frenet.com.br), the Brazilian
shipping gateway that quotes and tracks across many carriers (Correios, Jadlog,
Loggi, …). Archetype A: a local stdio MCP server in `mcp/` calls the Frenet REST
API with the merchant's own token.

## Connect

There is no Hay.chat-wide Frenet app: each merchant connects their own account.

| Field          | What it is                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| API token      | The access token from the Frenet panel (painel.frenet.com.br → Dados cadastrais → Chave de acesso). Encrypted. |
| Origin CEP     | The ship-from CEP used for quotes when the agent is not given one.                                             |
| Stale tracking | Days without movement after which a shipment counts as stuck (default 5). Advanced.                            |

The connection test (`onValidateAuth`) calls `GET /shipping/info` with the
token and requires the services list back. No server env vars are needed.

## Tools

All four tools only read (`mcp/tool-risk.js`); none returns personal data.

| Tool                    | What it does                                                                                                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frenet_quote_shipping` | Quotes items (weight kg + dimensions cm per unit, quantity) and an order value to a CEP. Options sorted by price, with delivery days, cheapest/fastest in `summary`, and the services that could not quote with Frenet's reason.                      |
| `frenet_track_shipment` | Tracks a number for any carrier. Same shape as `correios_track_shipment`: `status`, `statusDescription`, `delivered`, `deliveredAt`, `lastEvent`, `events` (newest first, up to 20), `eventCount`, `tracking` (stale flag), `trackingUrl`, `summary`. |
| `frenet_list_carriers`  | Carriers and services enabled on the account, with service codes.                                                                                                                                                                                     |
| `frenet_lookup_cep`     | Street, district, city and state of a CEP.                                                                                                                                                                                                            |

- Tracking needs a Frenet service code. The tool resolves it from, in order:
  `service_code` (code or name, e.g. `SEDEX`), `carrier` (name or code,
  accent/case-insensitive), a Correios-format number (first Correios service),
  or the account's only carrier. Otherwise it answers `BAD_INPUT` listing the
  carriers so the agent can ask. The services list is cached for 10 minutes.
- `status` is `in_transit`, `out_for_delivery`, `awaiting_pickup`, `delivered`,
  `delivery_failed` or `returned`, read from the carrier's Portuguese event text.
- Empty tracking answers `NOT_FOUND` with Frenet's `ErrorMessage` and tells the
  agent not to say the parcel is lost.
- Quote prices are the ones after the store's Frenet shipping rules (what the
  customer pays at checkout). `OriginalShippingPrice` / `OriginalDeliveryTime`
  are store-internal and dropped.
- CEPs are validated (8 digits, not all zeros; `01310-100`, `01.310-100`
  accepted) before any request.
- Errors use the shared codes: `BAD_INPUT`, `PRECONDITION` (no origin CEP, no
  services enabled), `NOT_FOUND`, `AUTH_FAILED` (401), `SCOPE_MISSING` (403),
  `PROVIDER_REFUSED`, `RATE_LIMITED`, `PROVIDER_DOWN`. Network errors, 429 and
  5xx are retried once (every call is side-effect free).

Out of scope for now: creating orders/labels, cancelling labels, the tracking
webhook.

## Frenet API notes

Verified against the OpenAPI documents on https://docs.frenet.com.br
(`reference/getshippinginfo`, `calculateshippingquote`, `trackorder`,
`getaddressbycep`) and the error table at `docs/erros`:

- Server `https://api.frenet.com.br`; every request sends the token in a
  `token` header.
- `GET /shipping/info` → `{ Message, ShippingSeviceAvailableArray: [{ ServiceCode, ServiceDescription, Carrier, CarrierCode }] }`
- `POST /shipping/quote` body `{ SellerCEP, RecipientCEP, ShipmentInvoiceValue, ShippingServiceCode?, RecipientCountry?, ShippingItemArray: [{ Weight, Length, Height, Width, Quantity, SKU? }] }`
  → `{ ShippingSevicesArray: [{ Carrier, CarrierCode, ServiceCode, ServiceDescription, ShippingPrice, DeliveryTime, Error, Msg, … }] }`
- `POST /tracking/trackinginfo` body `{ ShippingServiceCode, TrackingNumber }` (both required)
  → `{ TrackingNumber, TrackingUrl, ServiceDescrition, ErrorMessage, TrackingEvents: [{ EventDateTime, EventLocation, EventDescription, EventType }] }`
- `GET /CEP/Address/{cep}` → `{ CEP, City, District, Street, UF, Message }`
- The "Sevice" / "Descrition" typos are Frenet's field names.

Not verified (marked `TODO(verify)` in code): the error body shape; whether a
bad token gets 401 or a 200 with only `Message` (both handled); the
`EventDateTime` format (ISO and `dd/MM/yyyy HH:mm` both read, Brasília time when
no offset); `EventType` values; business vs calendar `DeliveryTime`; how an
unknown CEP is answered (404 and empty 200 both handled); that any service code
of the right carrier tracks its parcels. No rate limit is documented.

## Dependencies

`mcp/package.json` declares `@modelcontextprotocol/sdk`, `zod` and
`@hay/plugin-sdk`; `scripts/build-plugins.sh` runs `npm install` in `mcp/`.

## Develop

```bash
npm run build --workspace=plugins/core/frenet
npm run test --workspace=plugins/core/frenet
```
