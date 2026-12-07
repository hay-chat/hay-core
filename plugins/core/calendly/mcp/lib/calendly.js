/**
 * Calendly domain helpers shared by the tools: the connected user, event-type
 * lookup by name, scheduled-event search, and the shapes the agent sees.
 *
 * Endpoints (Calendly API v2, https://developer.calendly.com/api-docs):
 *   GET  /users/me                              connected user (uri, timezone, organization)
 *   GET  /event_types?user=…&active=true         the user's event types
 *   GET  /event_types/{uuid}                     one event type (locations, questions, is_paid)
 *   GET  /event_type_available_times             open times (≤ 31 days per request)
 *   GET  /scheduled_events?invitee_email=…       meetings with an invitee (organization or user)
 *   GET  /scheduled_events/{uuid}                one meeting
 *   GET  /scheduled_events/{uuid}/invitees       its invitees (cancel/reschedule URLs)
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { calApi, calListAll } = require("./client");
const { matchItem, formatRange } = require("./format");

let userCache = null;
/** null = not tried yet; true/false = whether organization-wide event search is allowed. */
let orgScopeAllowed = null;

function resetCaches() {
  userCache = null;
  orgScopeAllowed = null;
}

/** The last path segment of a Calendly URI, or the value itself when it is already a uuid. */
function uuidOf(uriOrId) {
  const raw = String(uriOrId ?? "").trim();
  if (!raw) return "";
  const parts = raw.split("?")[0].split("/").filter(Boolean);
  return parts[parts.length - 1] || "";
}

/** The connected Calendly user: `{ uri, name, email, timezone, schedulingUrl, organization }`. */
async function currentUser() {
  if (userCache) return userCache;
  const res = await calApi("GET", "/users/me");
  const u = res?.resource ?? {};
  userCache = {
    uri: u.uri,
    name: u.name ?? null,
    email: u.email ?? null,
    timezone: u.timezone || "UTC",
    schedulingUrl: u.scheduling_url ?? null,
    organization: u.current_organization ?? null,
  };
  return userCache;
}

// ─────────────────────────── event types ───────────────────────────

/** Active event types of the connected user (personal, team and organization ones they host). */
async function listEventTypes() {
  const user = await currentUser();
  const { items } = await calListAll("/event_types", { user: user.uri, active: true });
  return items;
}

function shapeEventType(et) {
  const out = {
    id: uuidOf(et.uri),
    name: et.name ?? null,
    durationMinutes: et.duration ?? null,
    kind: et.kind ?? null,
    schedulingUrl: et.scheduling_url ?? null,
  };
  if (Array.isArray(et.duration_options) && et.duration_options.length > 1) {
    out.durationOptions = et.duration_options;
  }
  if (et.pooling_type) out.poolingType = et.pooling_type;
  if (et.is_paid) out.paid = true;
  if (et.secret) out.secret = true;
  const locations = (et.locations || []).map((l) => l.kind).filter(Boolean);
  if (locations.length) out.locations = locations;
  if (et.description_plain) out.description = String(et.description_plain).slice(0, 300);
  return out;
}

/**
 * Resolve an event type from a name, slug, id or URI. With nothing given and
 * a single event type, that one is used. Ambiguity is returned, never guessed.
 */
async function resolveEventType(query) {
  const types = await listEventTypes();
  if (!types.length) {
    throw toolError(
      "NOT_FOUND",
      "This Calendly account has no active event types, so nothing can be booked. Hand the " +
        "conversation to the team.",
    );
  }
  const raw = String(query ?? "").trim();
  if (!raw) {
    if (types.length === 1) return types[0];
    throw toolError(
      "BAD_INPUT",
      "Several kinds of meeting can be booked. Ask the customer which one they want.",
      { details: { field: "eventType", matches: types.map(shapeEventType) } },
    );
  }
  const { match, candidates } = matchItem(
    types,
    raw,
    (et) => [et.uri, uuidOf(et.uri)],
    (et) => [et.name, et.slug],
  );
  if (match) return match;
  if (candidates.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `"${raw}" matches several kinds of meeting. Ask the customer which one they mean.`,
      { details: { field: "eventType", matches: candidates.map(shapeEventType) } },
    );
  }
  throw toolError(
    "NOT_FOUND",
    `No event type called "${raw}". Offer one of these instead: ` +
      types.map((et) => et.name).join(", ") +
      ".",
    { details: { field: "eventType", available: types.map(shapeEventType) } },
  );
}

/** Full event type (locations, custom questions, is_paid) for an event type from the list. */
async function eventTypeDetail(eventType) {
  const res = await calApi("GET", eventType.uri);
  return res?.resource ?? eventType;
}

/**
 * Open start times for an event type in [start, end] (UTC Dates, ≤ 31 days).
 * @returns {Promise<Array<{ start: string, inviteesRemaining: number|null, schedulingUrl: string|null }>>}
 */
async function availableTimes(eventTypeUri, start, end) {
  const res = await calApi("GET", "/event_type_available_times", {
    query: {
      event_type: eventTypeUri,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
    },
  });
  return (res?.collection || [])
    .filter((slot) => !slot.status || slot.status === "available")
    .map((slot) => ({
      start: slot.start_time,
      inviteesRemaining: slot.invitees_remaining ?? null,
      schedulingUrl: slot.scheduling_url ?? null,
    }))
    .sort((a, b) => new Date(a.start) - new Date(b.start));
}

// ──────────────────────── scheduled events ────────────────────────

/**
 * Scheduled events with this invitee. Organization-wide when the connected
 * user is an organization admin/owner (every host's meetings); otherwise the
 * connected user's own meetings. The first 403 on the organization scope is
 * remembered for the life of the server.
 */
async function eventsForInvitee(email, query) {
  const user = await currentUser();
  const base = { invitee_email: email, ...query };
  if (orgScopeAllowed !== false && user.organization) {
    try {
      const res = await calListAll(
        "/scheduled_events",
        { ...base, organization: user.organization },
        { maxPages: 1, pageSize: 50 },
      );
      orgScopeAllowed = true;
      return res;
    } catch (err) {
      if (err?.status !== 403) throw err;
      orgScopeAllowed = false;
    }
  }
  return calListAll(
    "/scheduled_events",
    { ...base, user: user.uri },
    { maxPages: 1, pageSize: 50 },
  );
}

async function getEvent(uid) {
  const id = uuidOf(uid);
  if (!id) {
    throw toolError("BAD_INPUT", "Pass the bookingUid from list_bookings.", {
      details: { field: "bookingUid" },
    });
  }
  const res = await calApi("GET", `/scheduled_events/${encodeURIComponent(id)}`);
  return res?.resource;
}

async function getInvitees(uid) {
  const { items } = await calListAll(
    `/scheduled_events/${encodeURIComponent(uuidOf(uid))}/invitees`,
    {},
    { maxPages: 2 },
  );
  return items;
}

/** "Zoom (https://…)", "Calendly Office", "Phone call to +1…" — what a reply can say. */
function describeLocation(loc) {
  if (!loc || typeof loc !== "object") return null;
  const type = loc.type || loc.kind;
  if (loc.join_url) return `${type} (${loc.join_url})`;
  if (loc.location) return String(loc.location);
  if (type === "inbound_call" && loc.phone_number) return `Call ${loc.phone_number}`;
  return type || null;
}

function shapeEvent(ev, tz) {
  const out = {
    bookingUid: uuidOf(ev.uri),
    name: ev.name ?? null,
    status: ev.status === "canceled" ? "cancelled" : ev.status,
    start: ev.start_time,
    end: ev.end_time,
    when: formatRange(ev.start_time, ev.end_time, tz),
    timeZone: tz,
  };
  const location = describeLocation(ev.location);
  if (location) out.location = location;
  const hosts = (ev.event_memberships || []).map((m) => m.user_name).filter(Boolean);
  if (hosts.length) out.hosts = hosts;
  if (ev.cancellation) {
    out.cancellation = {
      by: ev.cancellation.canceled_by ?? null,
      reason: ev.cancellation.reason ?? null,
    };
  }
  return out;
}

function shapeInvitee(inv) {
  const out = {
    name: inv.name ?? null,
    email: inv.email ?? null,
    status: inv.status === "canceled" ? "cancelled" : inv.status,
    timeZone: inv.timezone ?? null,
  };
  if (inv.status === "active") {
    if (inv.reschedule_url) out.rescheduleUrl = inv.reschedule_url;
    if (inv.cancel_url) out.cancelUrl = inv.cancel_url;
  }
  const answers = (inv.questions_and_answers || []).filter((qa) => qa && qa.answer);
  if (answers.length)
    out.answers = answers.map((qa) => ({ question: qa.question, answer: qa.answer }));
  return out;
}

module.exports = {
  resetCaches,
  uuidOf,
  currentUser,
  listEventTypes,
  shapeEventType,
  resolveEventType,
  eventTypeDetail,
  availableTimes,
  eventsForInvitee,
  getEvent,
  getInvitees,
  describeLocation,
  shapeEvent,
  shapeInvitee,
};
