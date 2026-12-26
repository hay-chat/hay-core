/**
 * Booking tools — "book it for me", "what meetings do I have", "cancel it".
 *
 *   create_booking   GET event types → GET event type → GET available times → POST /invitees
 *   list_bookings    GET /scheduled_events?invitee_email=…
 *   get_booking      GET /scheduled_events/{uuid} + GET …/invitees
 *   cancel_booking   GET event + invitees (ownership, status, group) → POST …/cancellation
 *
 * create_booking uses Calendly's Scheduling API (POST /invitees, generally
 * available): Calendly sends the usual confirmation and calendar invite. Where
 * Calendly refuses it (paid event types, an account or plan without access),
 * the tool says to send a single-use link with create_scheduling_link instead.
 *
 * Calendly has no reschedule endpoint: get_booking returns the invitee's own
 * reschedule link.
 */

const { z } = require("zod");
const { toolError, isToolError } = require("@hay/plugin-sdk/tool-errors");
const { calApi } = require("../lib/client");
const {
  handle,
  matchItem,
  cleanEmail,
  resolveTimeZone,
  parseMoment,
  formatLocal,
  formatRange,
  toUtcIso,
} = require("../lib/format");
const {
  uuidOf,
  currentUser,
  resolveEventType,
  eventTypeDetail,
  availableTimes,
  eventsForInvitee,
  getEvent,
  getInvitees,
  shapeEvent,
  shapeInvitee,
} = require("../lib/calendly");
const { inviteeEmailFor, assertInviteeOf, verifiedEmailOrNull } = require("../lib/identity");
const { sameEmail, callerIdentity } = require("@hay/plugin-sdk/identity");
const { takeBookingSlot } = require("../lib/booking-cap");

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LISTED = 10;
const MAX_GUESTS = 10;

const LINK_FALLBACK =
  "Send the customer a booking link with create_scheduling_link instead; they pick the time " +
  "themselves.";

const BOOKING_UID = z
  .string()
  .describe("The bookingUid from list_bookings (a Calendly event id or URI).");
const ATTENDEE_EMAIL = z
  .string()
  .optional()
  .describe(
    "Leave out: the customer is the verified person in this conversation. If given, it must be " +
      "their verified email; any other is refused.",
  );
const TIME_ZONE = z
  .string()
  .optional()
  .describe("IANA time zone to show times in. Defaults to the invitee's or the account's.");

// ───────────────────────────── location ─────────────────────────────

const LOCATION_WORDS = {
  physical: "in person office address",
  ask_invitee: "customer address their place where you want",
  outbound_call: "phone call we call you",
  inbound_call: "phone call you call us",
  google_conference: "google meet video",
  zoom_conference: "zoom video",
  microsoft_teams_conference: "teams microsoft video",
  gotomeeting_conference: "gotomeeting goto video",
  webex_conference: "webex video",
  custom: "other",
};

function describeLocationOption(cfg) {
  const label = cfg.kind.replace(/_/g, " ");
  return cfg.location ? `${label}: ${cfg.location}` : label;
}

/**
 * The `location` object Calendly needs for this event type, or undefined when it
 * takes none. Calendly's rules: omit it for round-robin event types and for
 * event types without locations; otherwise send `kind`, plus `location` for
 * physical/custom (the configured place) and ask_invitee/outbound_call (what
 * the invitee gives: an address or the phone number to call).
 */
function buildLocation(detail, { location, locationDetails, attendeePhoneNumber }) {
  const configs = (detail.locations || []).filter((cfg) => cfg && cfg.kind);
  if (detail.pooling_type === "round_robin" || configs.length === 0) return undefined;

  let chosen = configs.length === 1 ? configs[0] : null;
  if (!chosen) {
    const { match } = location
      ? matchItem(
          configs,
          location,
          (cfg) => [cfg.kind],
          (cfg) => [
            cfg.kind.replace(/_/g, " "),
            cfg.location || "",
            LOCATION_WORDS[cfg.kind] || "",
          ],
        )
      : { match: null };
    if (!match) {
      throw toolError(
        "BAD_INPUT",
        "This meeting can take place in several ways. Ask the customer which one they want: " +
          configs.map(describeLocationOption).join("; ") +
          ". Then pass it as `location`.",
        { details: { field: "location", options: configs.map(describeLocationOption) } },
      );
    }
    chosen = match;
  }

  const body = { kind: chosen.kind };
  if (chosen.kind === "physical" || chosen.kind === "custom") {
    const place = chosen.location || locationDetails;
    if (place) body.location = String(place);
  } else if (chosen.kind === "ask_invitee") {
    const place = locationDetails || (configs.length === 1 ? location : undefined);
    if (!place || !String(place).trim()) {
      throw toolError(
        "BAD_INPUT",
        "This meeting takes place where the customer chooses. Ask them for the address or place " +
          "and pass it as `locationDetails`.",
        { details: { field: "locationDetails" } },
      );
    }
    body.location = String(place).trim();
  } else if (chosen.kind === "outbound_call") {
    const phone =
      locationDetails || attendeePhoneNumber || (configs.length === 1 ? location : undefined);
    if (!phone || !String(phone).replace(/\D/g, "")) {
      throw toolError(
        "BAD_INPUT",
        "The host will phone the customer. Ask for the phone number to call (with country code) " +
          "and pass it as `attendeePhoneNumber`.",
        { details: { field: "attendeePhoneNumber" } },
      );
    }
    body.location = String(phone).trim();
  }
  return body;
}

// ───────────────────────────── questions ─────────────────────────────

/**
 * Calendly's `questions_and_answers` from the answers the agent collected,
 * keyed by question text (matched leniently). Required questions must be
 * answered; Calendly needs the exact question text and its position.
 */
function buildAnswers(detail, answers = {}) {
  const questions = (detail.custom_questions || []).filter(
    (q) => q && q.name && q.enabled !== false,
  );
  const given = Object.entries(answers || {}).filter(([, a]) => String(a ?? "").trim());
  const out = [];
  const used = new Set();
  for (const [key, answer] of given) {
    const { match } = matchItem(
      questions,
      key,
      (q) => [q.name],
      (q) => [q.name],
    );
    if (!match) {
      throw toolError(
        "BAD_INPUT",
        `"${key}" is not one of this meeting's questions. Its questions are: ` +
          (questions.length ? questions.map((q) => q.name).join("; ") : "none") +
          ".",
        { details: { field: "answers" } },
      );
    }
    if (used.has(match.name)) continue;
    used.add(match.name);
    out.push({
      question: match.name,
      answer: String(answer).trim(),
      position: match.position ?? 0,
    });
  }
  const missing = questions.filter((q) => q.required && !used.has(q.name));
  if (missing.length) {
    const describe = (q) =>
      Array.isArray(q.answer_choices) && q.answer_choices.length
        ? `${q.name} (one of: ${q.answer_choices.join(", ")})`
        : q.name;
    throw toolError(
      "BAD_INPUT",
      "The booking form has required questions. Ask the customer: " +
        missing.map(describe).join("; ") +
        ". Pass the replies in `answers`, keyed by question.",
      { details: { field: "answers", questions: missing.map((q) => q.name) } },
    );
  }
  return out.sort((a, b) => a.position - b.position);
}

// ───────────────────────────── tools ─────────────────────────────

function registerBookingTools(server) {
  server.tool(
    "create_booking",
    "Book a meeting for the customer on Calendly (Calendly sends them the confirmation and " +
      "calendar invite). Flow: get_available_slots → confirm the time with the customer → " +
      "create_booking with that exact `start`. Checks the time is still open and asks for " +
      "anything the meeting type requires (location, form answers). If Calendly cannot book " +
      "directly, the error says to use create_scheduling_link.",
    {
      eventType: z
        .string()
        .optional()
        .describe(
          "Which meeting, by name or id from list_event_types. Omit when there is only one.",
        ),
      start: z
        .string()
        .describe(
          "Start time: an exact `start` from get_available_slots (UTC, e.g. " +
            "'2027-06-15T14:00:00Z'), or 'YYYY-MM-DDTHH:MM' in attendeeTimeZone.",
        ),
      attendeeName: z.string().describe("The customer's full name."),
      attendeeEmail: z
        .string()
        .optional()
        .describe(
          "The customer's email; Calendly sends the invite there. Defaults to the verified " +
            "customer's email.",
        ),
      attendeeTimeZone: z
        .string()
        .optional()
        .describe(
          "The customer's IANA time zone, e.g. 'Europe/London'. Defaults to the account's.",
        ),
      attendeePhoneNumber: z
        .string()
        .optional()
        .describe(
          "Phone with country code, e.g. '+14155551234'. For SMS reminders, and the number to " +
            "call when the host phones the customer.",
        ),
      location: z
        .string()
        .optional()
        .describe(
          'Which way to meet, only when the meeting type offers several, e.g. "zoom", "phone", ' +
            '"in person".',
        ),
      locationDetails: z
        .string()
        .optional()
        .describe("The address or place the customer gives, when the meeting type asks for one."),
      answers: z
        .record(z.string(), z.string())
        .optional()
        .describe('Replies to the booking form, keyed by question, e.g. {"Company name": "Acme"}.'),
      guests: z.array(z.string()).optional().describe("Other people's emails to invite (max 10)."),
    },
    handle(async (args, extra) => {
      const user = await currentUser();
      const tz = resolveTimeZone(args.attendeeTimeZone, user.timezone, "attendeeTimeZone");
      const now = new Date();

      const name = String(args.attendeeName ?? "").trim();
      if (!name) {
        throw toolError("BAD_INPUT", "Ask the customer for their name.", {
          details: { field: "attendeeName" },
        });
      }
      const emailRaw =
        args.attendeeEmail && args.attendeeEmail.trim()
          ? args.attendeeEmail
          : verifiedEmailOrNull(extra);
      if (!emailRaw) {
        throw toolError(
          "BAD_INPUT",
          "Ask the customer for their email; Calendly sends the invite there.",
          { details: { field: "attendeeEmail" } },
        );
      }
      const email = cleanEmail(emailRaw);
      const guests = (args.guests || []).map((g) => cleanEmail(g, "guests"));
      if (guests.length > MAX_GUESTS) {
        throw toolError("BAD_INPUT", `Calendly allows at most ${MAX_GUESTS} guests.`, {
          details: { field: "guests" },
        });
      }

      const moment = parseMoment(args.start, tz, "start", now);
      if (moment.dayOnly) {
        throw toolError(
          "BAD_INPUT",
          "Pass a start time, not only a day. Call get_available_slots and use one of its `start` values.",
          { details: { field: "start" } },
        );
      }
      if (moment.date <= now) {
        throw toolError(
          "BAD_INPUT",
          "That time has already passed. Check the time with the customer.",
          {
            details: { field: "start" },
          },
        );
      }

      const et = await resolveEventType(args.eventType);
      const detail = await eventTypeDetail(et);
      if (detail.is_paid) {
        throw toolError(
          "PRECONDITION",
          `${et.name} requires payment, which Calendly only takes on its booking page. ${LINK_FALLBACK}`,
          { details: { reason: "PAID_EVENT_TYPE" } },
        );
      }
      const location = buildLocation(detail, args);
      const questionsAndAnswers = buildAnswers(detail, args.answers);

      // Re-check the slot so a taken time is refused with alternatives, not a raw 400.
      const windowStart = new Date(
        Math.max(now.getTime() + 60 * 1000, moment.date.getTime() - DAY_MS),
      );
      const slots = await availableTimes(
        et.uri,
        windowStart,
        new Date(moment.date.getTime() + DAY_MS),
      );
      const wanted = moment.date.getTime();
      if (!slots.some((s) => new Date(s.start).getTime() === wanted)) {
        const nearest = [...slots]
          .sort(
            (a, b) =>
              Math.abs(new Date(a.start).getTime() - wanted) -
              Math.abs(new Date(b.start).getTime() - wanted),
          )
          .slice(0, 5)
          .sort((a, b) => new Date(a.start) - new Date(b.start))
          .map((s) => ({ start: s.start, local: formatLocal(s.start, tz) }));
        throw toolError(
          "PRECONDITION",
          `${formatLocal(moment.date, tz)} (${tz}) is not open for ${et.name}.` +
            (nearest.length
              ? ` Open times nearby: ${nearest.map((s) => s.local).join(", ")}. Offer one of those.`
              : " Nothing is open within a day of it; call get_available_slots for another range."),
          { details: { reason: "SLOT_TAKEN", alternatives: nearest } },
        );
      }

      const invitee = { name, email, timezone: tz };
      if (args.attendeePhoneNumber && args.attendeePhoneNumber.trim()) {
        invitee.text_reminder_number = args.attendeePhoneNumber.trim();
      }
      const body = { event_type: et.uri, start_time: toUtcIso(moment.date), invitee };
      if (location) body.location = location;
      if (questionsAndAnswers.length) body.questions_and_answers = questionsAndAnswers;
      if (guests.length) body.event_guests = guests;

      // Anyone may book (it runs without approval), so cap bookings per email and per hour.
      const identity = callerIdentity(extra);
      const invited = [email, ...guests];
      const ownInvite =
        identity.trust === "verified" && invited.every((e) => sameEmail(identity.email, e));
      takeBookingSlot(identity, invited, undefined, ownInvite);
      let res;
      try {
        res = await calApi("POST", "/invitees", { body });
      } catch (err) {
        if (err?.status === 403) {
          throw toolError(
            "PRECONDITION",
            "Calendly did not let Hay book this directly (the account's plan or permissions do " +
              `not include booking through the API). ${LINK_FALLBACK}`,
            { details: { reason: "SCHEDULING_API_UNAVAILABLE" } },
          );
        }
        if (err?.status === 400 && /payment/i.test(err.providerText || err.message)) {
          throw toolError("PRECONDITION", `${et.name} requires payment. ${LINK_FALLBACK}`, {
            details: { reason: "PAID_EVENT_TYPE" },
          });
        }
        if (isToolError(err) && err.code === "BAD_INPUT") {
          throw toolError(
            "BAD_INPUT",
            `${err.message}. Fix the details with the customer, or: ${LINK_FALLBACK}`,
            {
              details: err.details,
            },
          );
        }
        throw err;
      }

      const resource = res?.resource ?? {};
      const end = new Date(wanted + (detail.duration ?? et.duration ?? 0) * 60 * 1000);
      const when = formatRange(moment.date, end, tz);
      return {
        status: "BOOKED",
        bookingUid: uuidOf(resource.event),
        eventType: et.name,
        start: toUtcIso(moment.date),
        when,
        timeZone: tz,
        attendee: { name, email },
        rescheduleUrl: resource.reschedule_url ?? null,
        cancelUrl: resource.cancel_url ?? null,
        summary:
          `Booked ${et.name} for ${name} on ${when} (${tz}). Calendly is emailing the ` +
          `confirmation and calendar invite to ${email}.`,
      };
    }),
  );

  server.tool(
    "list_bookings",
    "Find the verified customer's Calendly meetings (upcoming by default). Use it when they ask " +
      "about their meeting, or to get the bookingUid before get_booking or cancel_booking.",
    {
      attendeeEmail: ATTENDEE_EMAIL,
      status: z
        .enum(["upcoming", "past", "cancelled", "all"])
        .optional()
        .describe("Which meetings: upcoming (default), past, cancelled or all."),
      timeZone: TIME_ZONE,
    },
    handle(async ({ attendeeEmail, status = "upcoming", timeZone }, extra) => {
      const who = inviteeEmailFor(extra, attendeeEmail);
      const user = await currentUser();
      const tz = resolveTimeZone(timeZone, user.timezone);
      const nowIso = new Date().toISOString();
      const query = {
        upcoming: { status: "active", min_start_time: nowIso, sort: "start_time:asc" },
        past: { status: "active", max_start_time: nowIso, sort: "start_time:desc" },
        cancelled: { status: "canceled", sort: "start_time:desc" },
        all: { sort: "start_time:desc" },
      }[status];

      const { items } = await eventsForInvitee(who.email, query);
      const bookings = items.slice(0, MAX_LISTED).map((ev) => shapeEvent(ev, tz));
      const label = status === "all" ? "" : `${status} `;
      const summary = bookings.length
        ? `${who.email} has ${items.length} ${label}meeting(s)` +
          (items.length > bookings.length ? ` (showing ${bookings.length})` : "") +
          ": " +
          bookings.map((b) => `${b.name}, ${b.when}`).join("; ") +
          ` (${tz}).`
        : `No ${label}meetings found for ${who.email}.`;
      return { attendeeEmail: who.email, status, bookings, summary };
    }),
  );

  server.tool(
    "get_booking",
    "Get one of the customer's Calendly meetings: time, location or video link, hosts, status, " +
      "their form answers, and their own reschedule and cancel links (Calendly has no reschedule " +
      "API: send the reschedule link when they want another time).",
    { bookingUid: BOOKING_UID, timeZone: TIME_ZONE },
    handle(async ({ bookingUid, timeZone }, extra) => {
      const [event, invitees] = await Promise.all([getEvent(bookingUid), getInvitees(bookingUid)]);
      const caller = assertInviteeOf(extra, invitees);
      const visible =
        caller.trust === "staff"
          ? invitees
          : invitees.filter((inv) => sameEmail(inv.email, caller.email));
      const user = await currentUser();
      const tz = resolveTimeZone(timeZone, visible[0]?.timezone || user.timezone);
      const booking = shapeEvent(event, tz);
      const own = visible.map(shapeInvitee);
      const out = {
        booking,
        invitees: own,
        summary:
          `${booking.name}, ${booking.when} (${tz}), ${booking.status}` +
          (booking.location ? `, ${booking.location}` : "") +
          ".",
      };
      const rescheduleUrl = own.find((i) => i.rescheduleUrl)?.rescheduleUrl;
      if (booking.status === "active" && rescheduleUrl) {
        out.next = `To move it, send the customer their reschedule link: ${rescheduleUrl}`;
      }
      return out;
    }),
  );

  server.tool(
    "cancel_booking",
    "Cancel one of the customer's upcoming Calendly meetings, with a reason Calendly includes in " +
      "the cancellation email. Confirm with the customer first; this cannot be undone. Refuses " +
      "group meetings with other attendees (cancelling would cancel it for everyone).",
    {
      bookingUid: BOOKING_UID,
      cancellationReason: z
        .string()
        .describe("Why it is cancelled, in a sentence; Calendly shows it to the host and invitee."),
    },
    handle(async ({ bookingUid, cancellationReason }, extra) => {
      const reason = String(cancellationReason ?? "").trim();
      if (!reason) {
        throw toolError(
          "BAD_INPUT",
          "Ask the customer why they are cancelling and pass it as cancellationReason.",
          {
            details: { field: "cancellationReason" },
          },
        );
      }
      const [event, invitees] = await Promise.all([getEvent(bookingUid), getInvitees(bookingUid)]);
      const caller = assertInviteeOf(extra, invitees);
      const user = await currentUser();
      const tz = resolveTimeZone(undefined, user.timezone);
      const booking = shapeEvent(event, tz);

      if (event.status === "canceled") {
        throw toolError(
          "PRECONDITION",
          `${booking.name} on ${booking.when} is already cancelled.`,
          {
            details: { reason: "ALREADY_CANCELLED" },
          },
        );
      }
      if (new Date(event.start_time) <= new Date()) {
        throw toolError(
          "PRECONDITION",
          `${booking.name} on ${booking.when} has already started or taken place, so it cannot be cancelled.`,
          { details: { reason: "IN_THE_PAST" } },
        );
      }
      const active = invitees.filter((inv) => inv.status === "active");
      const others =
        caller.trust === "staff"
          ? active.slice(1)
          : active.filter((inv) => !sameEmail(inv.email, caller.email));
      if (others.length) {
        const ownLink =
          caller.trust === "staff"
            ? null
            : (active.find((inv) => sameEmail(inv.email, caller.email))?.cancel_url ?? null);
        throw toolError(
          "PRECONDITION",
          "NOT DONE. Other people are booked on this meeting, and cancelling it would cancel it " +
            "for all of them." +
            (ownLink
              ? ` The customer can cancel only their own place with this link: ${ownLink}`
              : " Hand the conversation to the team."),
          { details: { reason: "GROUP_EVENT" } },
        );
      }

      await calApi(
        "POST",
        `/scheduled_events/${encodeURIComponent(uuidOf(bookingUid))}/cancellation`,
        {
          body: { reason },
        },
      );
      return {
        status: "CANCELLED",
        bookingUid: booking.bookingUid,
        when: booking.when,
        timeZone: tz,
        summary: `Cancelled ${booking.name} on ${booking.when} (${tz}). Calendly emails the cancellation to the invitee and the host.`,
      };
    }),
  );
}

module.exports = { registerBookingTools, buildLocation, buildAnswers };
