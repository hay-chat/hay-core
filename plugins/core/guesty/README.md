# Guesty plugin (`hay-plugin-guesty`)

Connects a [Guesty](https://www.guesty.com) account (property management for short-term rentals) so
the Hay agent can support a host's guests, whatever channel they booked on (Airbnb, Booking.com, Vrbo,
direct): "what time is check-in?", "how do I get in?", "is it free next weekend and how much?", "the
hot water is not working", "can I check in early?". Airbnb and Booking.com APIs are partner-only; a
PMS like Guesty is how Hay reaches those reservations (Jira HAY-177).

- **Archetype:** A, local bundled MCP server (`mcp/`) spawned over stdio.
- **Auth:** an OAuth application the host creates in Guesty (Integrations → Developer tools → OAuth
  applications): client ID + secret, exchanged for a 24-hour bearer token (OAuth client credentials,
  `POST https://open-api.guesty.com/oauth2/token`, `scope=open-api`). Per account, so no server env vars.
- **API base:** `https://open-api.guesty.com/v1`. Docs: <https://open-api-docs.guesty.com/llms.txt>,
  <https://open-api-docs.guesty.com/docs/authentication.md>, <https://open-api-docs.guesty.com/docs/rate-limits.md>.
- **Limits:** 15 req/s, 120/min, 5,000/h per account (429 retried with `Retry-After`); **five access
  tokens per 24 hours per client ID**.

## Token handling (the five-a-day quota)

The worker is spawned on demand and idle-killed after a few minutes, so an in-memory token cache would
spend a token on most conversations and exhaust the quota by mid-morning. Instead:

- `src/guesty-auth.ts` keeps the token in `ctx.state` (capability `state`, encrypted at rest), keyed to
  a SHA-256 of client ID + secret, and requests a new one only within an hour of expiry or when the
  credentials change. Concurrent `onValidateAuth` / `onStart` share one request.
- The MCP server gets the token (`GUESTY_ACCESS_TOKEN`, `GUESTY_TOKEN_EXPIRES_AT`) and the credentials.
  It renews only if it outlives the token or Guesty answers 401, and at most once an hour per process,
  so a broken key cannot burn the quota. A renewed token there is not written back to state (the MCP
  process has no state API): worst case one extra token a day.
- A 429 from the token endpoint is reported as "the daily token quota is used up".

## Configuration

| Field                      | Required | Notes                                                                    |
| -------------------------- | -------- | ------------------------------------------------------------------------ |
| `clientId`                 | yes      | OAuth application client ID.                                             |
| `clientSecret`             | yes      | OAuth application secret (shown once by Guesty). Stored encrypted.       |
| `checkInDetailsDaysBefore` | no       | Advanced. Days before check-in that entry details may be shared (default 2, 0–14). |

## Tools

| Tool                          | Risk          | Playbook step                                        | Guesty calls |
| ----------------------------- | ------------- | ---------------------------------------------------- | ------------ |
| `guesty_find_reservation`     | read          | "My booking HMABCD1234: when is check-in, what did I pay?" | `GET /reservations-v3/search?filter[confirmationCode]`, `GET /guests-crud/{id}`, `GET /listings/{id}`, `GET /accounting-api/reservations/{id}/balance`, `GET /guest-folio/overview` |
| `guesty_get_check_in_details` | read          | "How do I get in? What's the address / door code?"   | gate + `GET /listings/{id}` (address, `checkInInstructions`, `publicDescription.access`) + `GET /guest-code?reservationId` |
| `guesty_get_listing_info`     | read          | "Is there parking? Are pets allowed?"                | `GET /listings?q` / `GET /listings/{id}` + `GET /properties/house-rules/` |
| `guesty_check_availability`   | read          | "Is it free 14–17 March for 3, how much?"            | `GET /availability-pricing/api/calendar/listings/minified/{id}` + `POST /quotes`, or `GET /listings?available=` |
| `guesty_add_reservation_note` | note          | "Note: arrives at 23:00"                              | gate + `POST /reservations-v3/{id}/comments` |
| `guesty_hand_off_to_team`     | note          | Escalate a request to the host's team                 | gate + `GET /reservations-v3?reservationIds` + `POST /communication/conversations/{id}/posts` (`module.type: note`) |
| `guesty_report_issue`         | other_write   | "The AC is broken"                                    | gate + `POST /tasks-open-api/create-single-task` |

No cancellations, alterations, price changes or payments in v1.

### The gate (`mcp/lib/reservations.js`)

Every reservation tool re-checks, in code, before anything is returned or written:

- staff (playground) → open;
- the verified customer core sent (`_meta["chat.hay/customer"]`) whose email/phone is on the guest → open;
- otherwise the confirmation code **plus** an email, phone (`@hay/plugin-sdk/identity`) or last name
  (accents/case ignored, at least 2 characters) matching the Guesty guest → open;
- an unknown code and non-matching details get the **same** `NOT_FOUND` message (no code probing).

Check-in details additionally require status `confirmed` or `checked_in` and today (listing time zone)
between check-in minus `checkInDetailsDaysBefore` and check-out. `GUEST_BACKUP` lock codes only from
the arrival day (Guesty: backup codes may change before then).

Never returned outside check-in details: street address, `publicDescription.access`,
`checkInInstructions`, `notes.keyCode`, `channelMetadata.guestContact` (holds a `suggestedDoorCode`),
guest email/phone. The public listing tool requests a field projection and still strips the address to
city/country; name search drops `q` hits that matched only the address or internal note.

No tool is `customerData`: core runs those only for verified customers, and OTA guests usually are not.

### Assumptions to verify against a live account

- Confirmation codes: the v3 search filters `confirmationCode` exactly; the tool tries the code as
  typed and upper-cased. Whether Guesty stores the Airbnb `HM…` code as `confirmationCode` (rather than
  only in `channelMetadata.externalReservationId`) is not stated in the docs.
- `GET /listings/{id}` `publicDescription` fields beyond those in the Property Descriptions guide
  (`houseRules`) are read if present.
- Folio balance sign: reported as Guesty returns it; the agent is told to confirm with the team before
  asking a guest to pay.
- `GET /guests-crud/{id}` `fields` is space-separated (as for `/guests-crud` `columns`); the reference
  only says "Fields".

## mcp/ dependencies

`mcp/` declares `@modelcontextprotocol/sdk`, `zod` and `@hay/plugin-sdk`. The runtime does not install
them: run `npm install --omit=dev` in `mcp/` at build/pack time (`hay plugin pack` inlines them). See
`.claude/skills/build-plugin/reference/anti-patterns.md`, "The mcp/ dependency gap".

## Tests

`npm test` (vitest): `src/guesty-auth.test.ts` (token stored and reused, renewed near expiry, new
credentials, concurrent callers, quota/credential errors) and `mcp/tests/` (fetch-stubbed flows per
tool: gate by last name/email/phone/verified/staff, identical answer for wrong code vs wrong details,
no address/door code/contact leak on any refusal, unconfirmed/too-early/ended stays refused, writes
never sent when the gate fails, 401 renewal, 429/5xx mapping, POST never replayed, tool-risk and i18n
completeness).
