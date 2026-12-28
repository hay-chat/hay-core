# Google Calendar plugin

Lets the agent book appointments straight into a business's Google Calendar, without Cal.com or
Calendly in between: it offers free times from the business's working hours, books with the
customer as a guest (Google emails the invitation, optionally with a Google Meet link), and looks
up, reschedules or cancels the appointments it booked. It talks to the Calendar REST API v3
(`https://www.googleapis.com/calendar/v3`) through the bundled MCP server in `mcp/`.

Tool names and shapes follow the Cal.com plugin (`list_event_types`, `get_available_slots`,
`create_booking`, `list_bookings`, `get_booking`, `reschedule_booking`, `cancel_booking`), so a
scheduling playbook written for one works with the other.

Docs used:
<https://developers.google.com/workspace/calendar/api/v3/reference> (freeBusy.query, events.list /
insert / patch / delete, calendarList.get), <https://developers.google.com/workspace/calendar/api/guides/errors>,
<https://developers.google.com/workspace/calendar/api/auth> (scopes),
<https://developers.google.com/identity/protocols/oauth2/web-server> (OAuth),
<https://developers.google.com/workspace/calendar/api/guides/create-events> (Meet links).

## Why the REST API and not Google's hosted Calendar MCP server

Google runs a Calendar MCP server (`https://calendarmcp.googleapis.com/mcp/v1`, GA with the
Workspace MCP servers in November 2026, multi-user OAuth). It is not used because:

- Its tools are generic (`list_events`, `create_event`, `suggest_time`…): the agent would see every
  event's title and guests, and working hours, slot grid, buffer, notice, booking window, the
  re-check before writing and "only the customer's own appointments" could not be enforced in code.
- Its Standard tier allows 5,000 requests a day per Cloud project, shared by every Hay.chat
  customer; the REST API has no daily cap (10,000/min per project, 600/min per user).

Google's policy from 1 February 2027 says external AI agents should use the MCP servers or the
Workspace CLI; agents that call REST directly stay on Standard-tier quotas
(<https://developers.google.com/workspace/tools-safety>). That fits this plugin's volume. If Google
tightens this, only `mcp/lib/client.js` and `mcp/lib/calendar.js` talk to Google.

## How it connects

Google OAuth 2.0, authorization code with offline access, through Hay.chat's Google app: core reads
`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`, runs the consent screen with
`access_type=offline&prompt=consent` (Google only returns a refresh token that way), and refreshes
the 1-hour access tokens. `startLocalStdio` gets `env` as a function, read before every call, so
the MCP server restarts with the fresh token after core refreshes it (same as the Olist ERP plugin).

Scopes, the narrowest that work (all "sensitive", none "restricted"):

| Scope                            | Why                                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `calendar.events.owned`          | Create, move and delete appointments, only on calendars the account owns (narrower than `calendar.events`) |
| `calendar.events.freebusy`       | Busy times without event details, including shared calendars listed under "Also check these calendars"     |
| `calendar.calendarlist.readonly` | Calendar names, time zones and the account's role, to check the settings                                   |

The connection test checks that every configured calendar is in the account and owned by it.

### Settings

| Field               | Default               | Meaning                                                                                     |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------- |
| `calendars`         | `primary`             | Bookable calendar IDs, comma-separated. Several = one per person/room; the agent asks which |
| `timeZone`          | the calendar's        | IANA zone of the working hours                                                              |
| `workingHours`      | `Mon-Fri 09:00-17:00` | e.g. `Mon-Fri 9:00-12:00, 13:00-18:00; Sat 9-13`, English/Portuguese/Spanish day names      |
| `slotMinutes`       | `30`                  | Appointment length and slot grid                                                            |
| `bufferMinutes`     | `0`                   | Kept free around every other event                                                          |
| `minNoticeHours`    | `2`                   | Earliest booking from now                                                                   |
| `maxDaysAhead`      | `30`                  | Latest booking from now                                                                     |
| `eventTitle`        | `Appointment`         | Event title prefix ("Appointment with Ana Silva")                                           |
| `addMeetLink`       | off                   | Adds a Google Meet link (`conferenceData.createRequest`, `hangoutsMeet`)                    |
| `conflictCalendars` | —                     | Advanced. Extra calendars whose busy time blocks bookings (free/busy only)                  |

## Tools

| Tool                  | Risk                 | What it does                                                                                                                                 |
| --------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_event_types`    | read                 | Bookable calendars with length, working hours, zone and rules                                                                                |
| `get_available_slots` | read                 | Working hours − freeBusy (own + conflict calendars) with buffer, notice and window; grouped by day, max 40, DST-safe; optional customer zone |
| `create_booking`      | write `other_write`  | Re-checks freeBusy for that day, then inserts with the customer as attendee, `sendUpdates=all`, private tags, optional Meet                  |
| `list_bookings`       | read (customer data) | The verified customer's tagged appointments (by email, and by phone when given at booking), upcoming or past 90 days                         |
| `get_booking`         | read (customer data) | One tagged appointment the customer owns                                                                                                     |
| `reschedule_booking`  | write `other_write`  | Re-checks the new time against the calendar's events minus the appointment itself, then patches start/end, `sendUpdates=all`                 |
| `cancel_booking`      | write `destructive`  | Deletes the customer's upcoming appointment, `sendUpdates=all`; held for approval                                                            |

Privacy rules, enforced in the tools:

- Free time comes from freeBusy (start/end only). Event lists request only time fields.
- Every appointment gets `extendedProperties.private` `hayBooking=1`, `hayAttendeeEmail` and
  (if given) `hayAttendeePhone` (all digits) and `hayAttendeePhoneKey` (last 8 digits, used only to
  narrow the search). Only events carrying the tag are ever read, moved or
  cancelled; any other event id answers the same NOT_FOUND, with no details.
- Listing, reading, moving and cancelling need the verified customer (or staff in the playground),
  and only their own appointments (`@hay/plugin-sdk/identity`). Booking does not need verification.
- Because anyone can book and booking runs without approval, `create_booking` is capped per plugin
  process (`mcp/lib/booking-cap.js`): at most 3 bookings per customer email per hour, and at most
  30 per hour in total from unverified callers. Staff are not capped. Over the cap it refuses with
  `PRECONDITION` / `BOOKING_LIMIT`.

Known limits: the free/busy check and the insert are two requests, so two bookings landing in the
same second can still collide (Google has no conditional insert). Recurring appointments, booking
into calendars the account does not own, and per-calendar working hours are out of scope.

## Build & test

```bash
npm run build --workspace=plugins/core/google-calendar
npm test      --workspace=plugins/core/google-calendar   # slot maths incl. DST, client retries/errors, every tool with mocked fetch, stdio respawn
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod`, native `fetch`); it needs
`npm install` inside `mcp/` before the worker can spawn it.

## Before production

- A Google Cloud project with the Calendar API enabled and an OAuth client (web application) with
  Hay.chat's callback `${API_URL}/oauth/callback` as redirect URI; mark it "Use this client for an
  AI-powered agent". Set `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` on the server.
- OAuth consent screen (External), branding verified, and **sensitive-scope verification** for the
  three scopes: verified domain, homepage and privacy policy on that domain, a justification per
  scope and an unlisted YouTube demo of the consent flow and each scope in use. Until then only test
  users can connect. No CASA assessment (no restricted scopes).
