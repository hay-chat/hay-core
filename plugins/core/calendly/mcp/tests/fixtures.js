/**
 * A small fake Calendly account for the tool tests: one host in an
 * organization, three event types, open slots and two scheduled meetings.
 * Shapes follow the Calendly API v2 reference (https://developer.calendly.com/api-docs).
 */

const API = "https://api.calendly.com";
const USER_URI = `${API}/users/USER1`;
const ORG_URI = `${API}/organizations/ORG1`;

const USER = {
  uri: USER_URI,
  name: "Rita Host",
  slug: "rita",
  email: "rita@clinic.example",
  scheduling_url: "https://calendly.com/rita",
  timezone: "Europe/Lisbon",
  current_organization: ORG_URI,
  resource_type: "User",
};

const INTRO = {
  uri: `${API}/event_types/ET-INTRO`,
  name: "30 Minute Intro Call",
  active: true,
  slug: "intro",
  scheduling_url: "https://calendly.com/rita/intro",
  duration: 30,
  kind: "solo",
  pooling_type: null,
  is_paid: false,
  locations: [{ kind: "zoom_conference" }],
  custom_questions: [
    {
      name: "Company name",
      type: "string",
      position: 0,
      enabled: true,
      required: true,
      answer_choices: [],
    },
    {
      name: "Anything else?",
      type: "text",
      position: 1,
      enabled: true,
      required: false,
      answer_choices: [],
    },
  ],
};

const CONSULT = {
  uri: `${API}/event_types/ET-CONSULT`,
  name: "Paid Consultation",
  active: true,
  slug: "consult",
  scheduling_url: "https://calendly.com/rita/consult",
  duration: 60,
  kind: "solo",
  is_paid: true,
  locations: [{ kind: "physical", location: "Rua Augusta 1, Lisbon" }],
  custom_questions: [],
};

const VISIT = {
  uri: `${API}/event_types/ET-VISIT`,
  name: "Home Visit",
  active: true,
  slug: "visit",
  scheduling_url: "https://calendly.com/rita/visit",
  duration: 45,
  kind: "solo",
  is_paid: false,
  locations: [{ kind: "ask_invitee" }, { kind: "outbound_call" }, { kind: "google_conference" }],
  custom_questions: [],
};

const EVENT_TYPES = [INTRO, CONSULT, VISIT];

// 17 June 2030, Lisbon is UTC+1 in summer: 14:00 local = 13:00Z.
const SLOT_TIMES = [
  "2030-06-17T09:00:00Z",
  "2030-06-17T13:00:00Z",
  "2030-06-17T13:30:00Z",
  "2030-06-18T08:00:00Z",
];

function slot(start) {
  return {
    status: "available",
    invitees_remaining: 1,
    start_time: start,
    scheduling_url: `https://calendly.com/rita/intro/${start}`,
  };
}

function scheduledEvent(id, overrides = {}) {
  return {
    uri: `${API}/scheduled_events/${id}`,
    name: "30 Minute Intro Call",
    status: "active",
    start_time: "2030-06-20T09:00:00.000000Z",
    end_time: "2030-06-20T09:30:00.000000Z",
    event_type: INTRO.uri,
    location: { type: "zoom", join_url: "https://zoom.us/j/123" },
    invitees_counter: { total: 1, active: 1, limit: 1 },
    event_memberships: [{ user: USER_URI, user_email: USER.email, user_name: "Rita Host" }],
    ...overrides,
  };
}

function invitee(eventId, email, overrides = {}) {
  return {
    uri: `${API}/scheduled_events/${eventId}/invitees/INV-${email}`,
    email,
    name: email.split("@")[0],
    status: "active",
    timezone: "Europe/Lisbon",
    event: `${API}/scheduled_events/${eventId}`,
    cancel_url: `https://calendly.com/cancellations/${eventId}-${email}`,
    reschedule_url: `https://calendly.com/reschedulings/${eventId}-${email}`,
    questions_and_answers: [{ question: "Company name", answer: "Acme", position: 0 }],
    ...overrides,
  };
}

/**
 * Routes for mockFetch. `state` (mutated by writes) holds:
 *   events: scheduled events; invitees: { [eventId]: invitee[] };
 *   slots: ISO start times; orgForbidden: 403 on organization-scoped event search;
 *   created: POST /invitees bodies; links: POST /scheduling_links bodies;
 *   cancelled: { id, body } for cancellations; inviteeReply: override for POST /invitees.
 */
function calendlyRoutes(state = {}) {
  state.events ??= [
    scheduledEvent("EV-ANA"),
    scheduledEvent("EV-BOB", {
      start_time: "2030-06-21T10:00:00Z",
      end_time: "2030-06-21T10:30:00Z",
    }),
  ];
  state.invitees ??= {
    "EV-ANA": [invitee("EV-ANA", "ana@example.com")],
    "EV-BOB": [invitee("EV-BOB", "bob@example.com")],
  };
  state.slots ??= SLOT_TIMES;
  state.created ??= [];
  state.links ??= [];
  state.cancelled ??= [];
  const page = (collection) => ({
    collection,
    pagination: { count: collection.length, next_page_token: null },
  });

  return [
    { path: "/users/me", reply: () => ({ resource: USER }) },
    {
      path: "/event_types",
      reply: ({ query }) => {
        if (query.get("user") !== USER_URI)
          return { status: 400, body: { title: "Invalid Argument", message: "user required" } };
        return page(EVENT_TYPES);
      },
    },
    {
      path: /^\/event_types\/[^/]+$/,
      reply: ({ path }) => {
        const et = EVENT_TYPES.find((e) => e.uri.endsWith(path));
        return et
          ? { resource: et }
          : {
              status: 404,
              body: {
                title: "Resource Not Found",
                message: "The server could not find the requested resource.",
              },
            };
      },
    },
    {
      path: "/event_type_available_times",
      reply: ({ query }) => {
        const from = new Date(query.get("start_time"));
        const to = new Date(query.get("end_time"));
        if (from < new Date())
          return {
            status: 400,
            body: { title: "Invalid Argument", message: "start_time must be in the future" },
          };
        return page(state.slots.filter((s) => new Date(s) >= from && new Date(s) <= to).map(slot));
      },
    },
    {
      method: "POST",
      path: "/scheduling_links",
      reply: ({ body }) => {
        state.links.push(body);
        return {
          status: 201,
          body: {
            resource: {
              booking_url: "https://calendly.com/d/abcd-1234/intro",
              owner: body.owner,
              owner_type: "EventType",
            },
          },
        };
      },
    },
    {
      method: "POST",
      path: "/invitees",
      reply: ({ body }) => {
        if (state.inviteeReply) return state.inviteeReply;
        state.created.push(body);
        return {
          status: 201,
          body: {
            resource: {
              uri: `${API}/scheduled_events/EV-NEW/invitees/INV-NEW`,
              email: body.invitee.email,
              name: body.invitee.name,
              status: "active",
              timezone: body.invitee.timezone,
              event: `${API}/scheduled_events/EV-NEW`,
              cancel_url: "https://calendly.com/cancellations/INV-NEW",
              reschedule_url: "https://calendly.com/reschedulings/INV-NEW",
            },
          },
        };
      },
    },
    {
      path: "/scheduled_events",
      reply: ({ query }) => {
        if (query.get("organization") && state.orgForbidden) {
          return {
            status: 403,
            body: {
              title: "Permission Denied",
              message: "You do not have permission to access this resource.",
            },
          };
        }
        const email = query.get("invitee_email");
        const status = query.get("status");
        const min = query.get("min_start_time");
        return page(
          state.events.filter(
            (ev) =>
              (!email ||
                (state.invitees[ev.uri.split("/").pop()] || []).some((i) => i.email === email)) &&
              (!status || ev.status === status) &&
              (!min || new Date(ev.start_time) >= new Date(min)),
          ),
        );
      },
    },
    {
      path: /^\/scheduled_events\/[^/]+\/invitees$/,
      reply: ({ path }) => page(state.invitees[path.split("/")[2]] || []),
    },
    {
      path: /^\/scheduled_events\/[^/]+$/,
      reply: ({ path }) => {
        const ev = state.events.find((e) => e.uri.endsWith(path));
        return ev
          ? { resource: ev }
          : {
              status: 404,
              body: {
                title: "Resource Not Found",
                message: "The server could not find the requested resource.",
              },
            };
      },
    },
    {
      method: "POST",
      path: /^\/scheduled_events\/[^/]+\/cancellation$/,
      reply: ({ path, body }) => {
        const id = path.split("/")[2];
        state.cancelled.push({ id, body });
        return {
          status: 201,
          body: {
            resource: {
              canceled_by: "Rita Host",
              reason: body?.reason ?? null,
              canceler_type: "host",
            },
          },
        };
      },
    },
  ];
}

module.exports = {
  calendlyRoutes,
  scheduledEvent,
  invitee,
  USER,
  INTRO,
  CONSULT,
  VISIT,
  ORG_URI,
  USER_URI,
};
