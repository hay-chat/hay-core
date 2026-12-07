# Cloudbeds plugin

Connects a hotel's [Cloudbeds](https://www.cloudbeds.com) PMS to Hay so the guest-support agent can
answer questions about the property, quote rooms and rates for dates, open a guest's own reservation,
pass a request to the front desk, and change the dates of or cancel a direct booking (both held for
approval).

Archetype A: a local MCP server in `mcp/` over the Cloudbeds API v1.3
(`https://api.cloudbeds.com/api/v1.3/{method}`), plus one v2 read (the reservation's cancellation
policy text). v1.3 is the current version of the PMS API; "API v2" in the Cloudbeds reference is a
set of newer resource endpoints on the same host (`/smart-policies/v1/…`, `/amenities/v1/…`), not a
replacement.

## How it connects

Two connection modes, chosen with **Connection mode**:

- **Connect with Cloudbeds** (OAuth 2.0, the default when the server has the app): the hotel clicks
  Connect (or **Connect App** on Hay.chat's Cloudbeds Marketplace page) and approves Hay.chat. Core
  runs the flow against `https://api.cloudbeds.com/api/v1.3/oauth` and
  `https://api.cloudbeds.com/api/v1.3/access_token`, stores the tokens and refreshes the access token
  (8 hours; the refresh token is valid 365 days from last use).
- **API key**: the hotel creates a property API key (Account → Apps & Marketplace → API
  Credentials → New Credentials → Create in the API Key column, with the scopes below) and pastes it.
  It starts with `cbat_`, does not expire while used at least once every 30 days, and is sent as
  `Authorization: Bearer`.

On save Hay calls `GET /getHotels` to check the credentials. A key "enabled for the entire
organization" covers several properties; the hotel then sets **Property ID** (Advanced), which the
check verifies. The property id is sent as `propertyID` and in the `X-PROPERTY-ID` header, which
Cloudbeds uses to route requests to the right region ("multi-island").

`oauthProviderInstall` is on: a connection started from the Cloudbeds Marketplace (Cloudbeds' flow A,
mandatory for certification) reaches Hay's callback without Hay's state, and core sends the hotel
through the dashboard connect page instead of exchanging that code.

### Scopes

| Scope               | Used for                                                                  |
| ------------------- | ------------------------------------------------------------------------- |
| `read:hotel`        | `getHotels`, `getHotelDetails` (connection check, property info)          |
| `read:room`         | `getAvailableRoomTypes`                                                   |
| `read:reservation`  | `getReservation(s)`, `getReservationsWithRateDetails`, policy text        |
| `write:reservation` | `putReservation` (arrival time, dates, cancel), `postReservationNote`     |

### Server setup for OAuth

| Variable                  | Value                                                         |
| ------------------------- | ------------------------------------------------------------- |
| `CLOUDBEDS_CLIENT_ID`     | Client ID of Hay.chat's Cloudbeds app. Unset = API-key mode only. |
| `CLOUDBEDS_CLIENT_SECRET` | Its client secret.                                            |

Redirect URI to register on the app (HTTPS, no wildcards): `${API_URL}/oauth/callback/hay-plugin-cloudbeds`.

## Tools

One tool per guest-support step, not per endpoint. Names are prefixed `cloudbeds_`.

| Tool                                 | Risk          | What it does                                                                                                   |
| ------------------------------------ | ------------- | -------------------------------------------------------------------------------------------------------------- |
| `cloudbeds_get_property_info`        | read          | Address, contacts, check-in/out times, late check-out rule, amenities, booking link, terms (cached 15 min)       |
| `cloudbeds_check_availability`       | read          | Free room types for dates (check_out or nights) and party, total and nightly price, cheapest first; quotes only |
| `cloudbeds_find_reservation`         | read          | Confirmation number (or OTA number) + last name or email → status, dates, rooms, total, paid, balance, policy   |
| `cloudbeds_add_reservation_request`  | `note`        | Guest request as a reservation note for the front desk, optional estimated arrival time                        |
| `cloudbeds_change_reservation_dates` | `exchange`    | Same rooms, guests and rate on new dates (`modifiedByGuest`, so the hotel's change deadline applies); re-priced  |
| `cloudbeds_cancel_reservation`       | `destructive` | Cancel as requested by the guest (`canceledByGuest`, Cloudbeds emails the guest), optional reason note          |

`exchange` is a money category (held for approval by default); `destructive` is always held.

### Who may open a reservation

Every reservation tool checks, on every call, before returning or changing anything:

- staff (dashboard playground): any reservation by number;
- the verified customer core sent with the call (`@hay/plugin-sdk/identity`) whose email or phone is
  on the reservation: by number alone;
- anyone else: the confirmation number **and** the last name (alone or ending a full name; case and
  accents ignored) or the email of a guest on the reservation.

A wrong name answers exactly like a wrong number, so the tools cannot reveal whose booking a number
is. Without a name or email (and no verified customer) nothing is looked up. Anonymised reservations
never match. Card details (`cardsOnFile`), documents, addresses, phone numbers and other guests'
contact details are never returned.

Changes and cancellations only run for `confirmed` / `not_confirmed` direct bookings whose stay has
not started. Bookings with an OTA reference (Booking.com, Expedia…) are refused with "change it on
that site or with the hotel team", because a change made only in Cloudbeds would not reach the OTA.
Split stays (rooms on different dates) are handed to the team.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`. Cloudbeds answers most
failures with HTTP 200 and `{ success: false, message }`; the client maps those too (`NOT_FOUND`,
`AUTH_FAILED` for a revoked app or an inactive approving user, `PROVIDER_REFUSED` with Cloudbeds'
words). Rate limit is 10 requests per second: 429 is retried for any method (honouring
`Retry-After`), 5xx and network errors for GETs only; a failed write is `OUTCOME_UNKNOWN`.

Out of scope: creating bookings (the agent sends the booking engine link), payments and refunds,
room moves/upgrades, guest profile changes, housekeeping.

## Build & test

```bash
npm run build --workspace=plugins/core/cloudbeds   # tsc for src/
npm test      --workspace=plugins/core/cloudbeds   # vitest: mocked-fetch tool tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Known gaps

- **OAuth token in the stdio server's env.** `onStart` passes `CLOUDBEDS_ACCESS_TOKEN` to
  `ctx.mcp.startLocalStdio` once. Cloudbeds OAuth tokens last 8 hours; a worker up longer than that
  gets `AUTH_FAILED` until it restarts. API keys are not affected.
- **API keys automatic delivery.** Cloudbeds prefers, and requires before certification, partner
  API keys: the same consent redirect, but the code is exchanged with
  `grant_type=urn:ietf:params:oauth:grant-type:api-key` for a permanent `cbat_` key. Core's
  code exchange always sends `authorization_code`, so the app has to run in Cloudbeds' OAuth 2.0
  mode until core can take a custom grant type.
- **Disconnect.** Cloudbeds requires partners to stop using a connection when the hotel disconnects
  the app (webhook `appstate_changed` or a failing `getAppState`) and to call
  `postAppState(app_state=disabled)` when the hotel disconnects in Hay. A revoked connection already
  surfaces as `AUTH_FAILED`; neither hook exists in core yet.

## Assumptions to verify against a live account

Checked against developers.cloudbeds.com (API reference OpenAPI blocks and guides); there was no
sandbox to make a successful call.

- The OAuth authorize URL (`/api/v1.3/oauth`, from the OAuth guide's FAQ) and whether it reads a
  space-separated `scope`; a partner app's scopes are set on its App Details page anyway.
- `getReservation` for an unknown id: handled as both HTTP 404 and `success:false` "not found".
- `getReservations?sourceReservationId=` matches the OTA reference in `thirdPartyIdentifier`; the
  tool only keeps exact matches.
- `getAvailableRoomTypes.roomRate` without daily rates: shown as the total when `roomRateDetailed`
  is missing.
- The v2 policy endpoint accepts the same bearer credential; it is best effort and the tools work
  without it.
