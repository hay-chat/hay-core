# Calendly plugin

Lets the agent run scheduling conversations on a connected [Calendly](https://calendly.com)
account: offer the kinds of meeting, find open times, book the meeting for the customer (or send
a single-use booking link), look up the customer's meetings and cancel one.

It spawns a local Node MCP server (`mcp/index.js`) over the **Calendly API v2**
(`https://api.calendly.com`). Tool names follow the Cal.com plugin (`plugins/core/calcom`) so a
scheduling playbook ports between the two.

## Tools

| Tool                     | Risk                 | What it does                                                                                          |
| ------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------- |
| `list_event_types`       | read                 | Active event types of the connected user (name, length, locations, booking page).                     |
| `get_available_slots`    | read                 | Open times for an event type (by name) in a range; default 7 days, Calendly caps a range at 31.       |
| `create_booking`         | `other_write`        | Re-checks the slot, then books via the Scheduling API (`POST /invitees`). Calendly emails the invite. |
| `create_scheduling_link` | `other_write`        | Single-use booking link (`POST /scheduling_links`, `max_event_count: 1`).                             |
| `list_bookings`          | read, customer data  | The verified customer's upcoming / past / cancelled meetings (`invitee_email` search).                |
| `get_booking`            | read, customer data  | One meeting with the customer's own reschedule and cancel links and form answers.                     |
| `cancel_booking`         | `destructive` (held) | Cancels the customer's own upcoming meeting with a reason.                                            |

Typical flow: `list_event_types` → `get_available_slots` → confirm → `create_booking`
(or `create_scheduling_link`).

Rules enforced in the tools, not the prompt:

- `create_booking` refuses a time that is no longer open (and offers the nearest open times),
  asks for required booking-form answers and for the location the event type needs
  (address for "invitee chooses", phone for "host calls"), and sends paid event types to the
  booking link (Calendly cannot take payment through the API).
- `list_bookings`, `get_booking` and `cancel_booking` act only for the customer Hay.chat verified
  for the conversation (`_meta["chat.hay/customer"]`, see `@hay/plugin-sdk/identity`); staff in
  the playground may give any email. Other attendees of a group meeting are never shown.
- `cancel_booking` refuses cancelled or past meetings, and group meetings with other attendees
  (Calendly cancels the whole event); it hands the customer their own cancel link instead.
- `create_booking` runs without approval and for anyone, so it is capped per plugin process
  (`mcp/lib/booking-cap.js`): at most 3 bookings per invited email (attendee or guest) per hour,
  and at most 30 bookings per hour in total from callers Hay.chat did not verify. Staff are not
  capped. Over the cap it refuses with `PRECONDITION` / `BOOKING_LIMIT`.
- Writes are never replayed after a timeout or 5xx (`OUTCOME_UNKNOWN`); 429 is retried with
  `Retry-After`.

Calendly has no reschedule endpoint: `get_booking` returns the invitee's `reschedule_url`.

Meeting search is organization-wide when the connected user is an organization admin or owner
(every host's meetings), otherwise it covers the connected user's own meetings.

## Configuration

| Field          | Notes                                                                   |
| -------------- | ----------------------------------------------------------------------- |
| `authMode`     | `oauth` (default when the server sets `CALENDLY_CLIENT_ID`) or `token`. |
| `clientId`     | Server only, from `CALENDLY_CLIENT_ID`.                                 |
| `clientSecret` | Server only, encrypted, from `CALENDLY_CLIENT_SECRET`.                  |
| `accessToken`  | Personal access token (token mode), encrypted.                          |

OAuth: `https://auth.calendly.com/oauth/authorize` / `https://auth.calendly.com/oauth/token`,
scopes `users:read event_types:read scheduled_events:read scheduled_events:write scheduling_links:write`.
A personal access token created after Calendly introduced scopes needs the same scopes.

## API references

- Overview and auth: https://developer.calendly.com/getting-started
- Scopes: https://developer.calendly.com/scopes
- OpenAPI (all endpoints used): https://calendly.stoplight.io/api/v1/projects/calendly/api-docs/nodes/reference%2Fcalendly-api%2Fopenapi.yaml
- Scheduling API (`POST /invitees`): https://developer.calendly.com/api-docs/calendly-api/scheduled-events/create-event-invitee
- Available times (31-day range): https://developer.calendly.com/api-docs/calendly-api/event-types/list-event-type-available-times
- Booking for AI agents: https://developer.calendly.com/schedule-events-with-ai-agents

## The `mcp/` dependency install

`mcp/node_modules` is gitignored; the SDK installs it on first spawn
(`npm install --omit=dev`, see `packages/plugin-sdk/sdk/mcp-runtime.ts`). To run the server by
hand: `npm install --omit=dev --prefix plugins/core/calendly/mcp`.

## Build and test

```bash
# from the repo root
npm run build --workspace=plugins/core/calendly
npm run test  --workspace=plugins/core/calendly
```
