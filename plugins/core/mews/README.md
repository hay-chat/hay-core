# Mews plugin

Connects a hotel's [Mews](https://www.mews.com) property to Hay so a guest-support agent can find a
guest's reservation (confirmation number + matching last name, email or phone), explain its dates,
state and balance, check availability and prices, answer property questions (check-in times,
contact, room types), pass requests to the hotel team as Mews tasks and file booking requests that
the hotel confirms.

API reference: <https://docs.mews.com/connector-api> (the old `mews-systems.gitbook.io/connector-api`
address now lives here; the docs index is <https://docs.mews.com/llms.txt>).

## How it connects

Every Connector API call is `POST {PlatformAddress}/api/connector/v1/{resource}/{action}` with the
credentials **in the JSON body** ([Requests](https://docs.mews.com/connector-api/guidelines/requests),
[Authentication](https://docs.mews.com/connector-api/guidelines/authentication)):

| Field | Whose | Where it lives |
| --- | --- | --- |
| `ClientToken` | The integration's (Hay.chat), issued by Mews after certification; the same for every property | Host env `MEWS_CLIENT_TOKEN`, surfaced as the managed, advanced, encrypted setting `clientToken` |
| `AccessToken` | The property's, generated when the hotel connects the integration in the Mews Marketplace | Plugin setting `accessToken` (encrypted, required) |
| `Client` | Name and version of the client application | Constant `CLIENT_NAME` in `src/index.ts` (`Hay.chat 1.0.0`) |

Platform addresses ([Environments](https://docs.mews.com/connector-api/guidelines/environments)):
production `https://api.mews.com`, demo `https://api.mews-demo.com` (advanced setting `environment`).
`onValidateAuth` calls `configuration/get` and refuses portfolio (multi-property) tokens.

**Token safety.** Because the tokens travel in the request body, the client (`mcp/lib/client.js`)
never logs a body, never puts it in an error, and scrubs both tokens out of any Mews error message
before it reaches the agent. `tests/client.test.js` and `src/index.test.ts` assert this, including
when Mews (or a transport error) quotes the body back.

### Testing against the demo hotel

Mews publishes public demo tokens on the
[Environments](https://docs.mews.com/connector-api/guidelines/environments#demo-environments) page
(e.g. integration "Connector API Test Client 2", Gross pricing enterprise). To try the plugin, set
`environment` to **Demo**, paste that page's AccessToken into `accessToken` and its ClientToken into
`clientToken` (or `MEWS_CLIENT_TOKEN`). The demo hotel is public and shared: never put real guest
data there. Its default bookable service is noisy; set **Stay service** to
`Connector API Hotel (Gross Pricing)` (its accommodation service) for realistic results. These tokens
are only documented here, never in code.

### Rate limits and errors

200 requests per AccessToken per 30 seconds (sliding window), `429` with `Retry-After`. The client
retries 429 for any operation, and 5xx/408/network errors for reads only; a write that failed that
way returns `OUTCOME_UNKNOWN` (never replayed). Mews status meanings
([Responses](https://docs.mews.com/connector-api/guidelines/responses)): 401 → `AUTH_FAILED`,
403 (business rule, message meant for the hotel) → `PROVIDER_REFUSED`, 400 → `BAD_INPUT`,
409 → `PRECONDITION`.

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `mews_find_reservation` | read | Reservation by confirmation number or OTA reference (`ChannelNumbers`), gated on the owner's last name, email or phone (or a verified customer). An unknown number, a wrong name and a company reservation all answer the same `NOT_FOUND` (`NO_MATCH`), so the tool is not an oracle for which numbers exist: dates in hotel time, check-in/out, state and meaning, room type, rate, guests, balance (charges − payments) |
| `mews_list_guest_reservations` | read (customerData) | The verified guest's current and upcoming stays, by email |
| `mews_get_property_info` | read | Name, address, phone, email, website, time zone, check-in from / check-out by, currencies, tax-inclusive pricing, room types. Never bank details |
| `mews_check_availability` | read | Room types free every night of the stay for the party size, priced on up to three public rates (default first) |
| `mews_add_staff_note` | note | `tasks/add` for the hotel team, linked to the reservation (`ServiceOrderId`) after the identity gate; a task from an unverified caller says the contact details were typed in chat and not verified |
| `mews_request_booking` | destructive (always held) | Re-checks availability and capacity, finds or creates the guest profile (never overwrites; a different name on the same email is refused with a neutral hand-off message, and the answer never says whether the email already had a profile), then `reservations/add` with `State: "Enquired"`, `SendConfirmationEmail: false`, `CheckOverbooking` and `CheckRateApplicability` on |

Operations used (each must be requested in the Mews certification form):
`configuration/get`, `services/getAll`, `services/getAvailability`, `resourceCategories/getAll`,
`rates/getAll`, `rates/getPricing`, `ageCategories/getAll`, `reservations/getAll/2023-06-06`,
`customers/getAll`, `customers/add`, `orderItems/getAll`, `payments/getAll`, `tasks/add`,
`reservations/add`.

Not exposed on purpose: cancelling or changing reservations, check-in/out, payments and refunds,
editing guest profiles, room assignment (room numbers are not shared over chat).

## Behaviour notes

- Dates are read and shown in the property's `TimeZoneIdentifier`. Nights are Mews time units
  starting at local midnight, converted to UTC; check-in/out come from the service's
  `StartOffset` / `EndOffset` ([Time units](https://docs.mews.com/connector-api/concepts/time-units)).
- The stay service is the one named in the advanced **Stay service** setting (any translation),
  otherwise the first active bookable service with nightly time units by `Ordering`.
- The balance sums `Open` + `Closed` order items of the reservation and its `Charged` payments, in
  the property's default currency. Payments made on a separate bill may not show; the agent says so.
- Single-property access tokens only.

## Dependencies

`mcp/` declares `@modelcontextprotocol/sdk`, `zod` and `@hay/plugin-sdk`; it uses native `fetch`.
Install them inside `mcp/` (`npm install --omit=dev`) as for the other archetype-A plugins: the
runtime does not install `mcp/` dependencies itself.

## Tests

```bash
npm run build --workspace=plugins/core/mews
npm run test  --workspace=plugins/core/mews
```
