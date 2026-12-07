/**
 * Gorgias API objects shaped like the examples in developers.gorgias.com/reference
 * (customer, ticket with messages, user, team). Override any field per test.
 */

function customer(overrides = {}) {
  return {
    id: 3924,
    email: "ana@example.com",
    name: "Ana Souza",
    firstname: "Ana",
    lastname: "Souza",
    language: "pt",
    timezone: "America/Sao_Paulo",
    note: "VIP since 2023.",
    created_datetime: "2023-04-13T03:27:56.973873",
    channels: [
      { id: 1, type: "email", address: "ana@example.com" },
      { id: 2, type: "email", address: "ana.work@example.com" },
      { id: 3, type: "phone", address: "+55 11 91234-5678" },
    ],
    ...overrides,
  };
}

function message(overrides = {}) {
  return {
    id: 924712,
    ticket_id: 123,
    channel: "email",
    via: "email",
    integration_id: 28643,
    public: true,
    from_agent: false,
    sender: { id: 3924, name: "Ana Souza", email: "ana@example.com" },
    source: {
      type: "email",
      from: { id: 7, name: "Ana Souza", address: "ana@example.com" },
      to: [{ id: 8, name: "Acme Support", address: "support@acme.test" }],
    },
    subject: "Broken mug",
    body_text: "Hello,\nmy mug arrived broken.\n\nAna",
    stripped_text: "Hello,\nmy mug arrived broken.",
    created_datetime: "2026-11-30T10:00:00.000000",
    ...overrides,
  };
}

function ticket(overrides = {}) {
  return {
    id: 123,
    status: "open",
    channel: "email",
    via: "email",
    subject: "Broken mug",
    priority: "normal",
    customer: { id: 3924, email: "ana@example.com", name: "Ana Souza" },
    assignee_user: null,
    tags: [{ id: 1, name: "damaged" }],
    messages: [
      message(),
      message({
        id: 924713,
        from_agent: true,
        sender: { id: 7, name: "Maria Lopes", email: "maria@acme.test" },
        source: {
          type: "email",
          from: { address: "support@acme.test" },
          to: [{ address: "ana@example.com" }],
        },
        body_text: "Sorry about that! Could you send a photo?",
        stripped_text: "Sorry about that! Could you send a photo?",
        created_datetime: "2026-11-30T11:00:00.000000",
      }),
      message({
        id: 924714,
        channel: "internal-note",
        public: false,
        from_agent: true,
        sender: { id: 7, name: "Maria Lopes" },
        source: null,
        body_text: "Customer has had 3 broken items this year.",
        stripped_text: null,
        created_datetime: "2026-11-30T11:05:00.000000",
      }),
    ],
    created_datetime: "2026-11-30T10:00:00.000000",
    last_message_datetime: "2026-11-30T11:05:00.000000",
    last_received_message_datetime: "2026-11-30T10:00:00.000000",
    updated_datetime: "2026-11-30T11:05:00.000000",
    closed_datetime: null,
    snooze_datetime: null,
    ...overrides,
  };
}

function user(overrides = {}) {
  return {
    id: 7,
    active: true,
    email: "maria@acme.test",
    name: "Maria Lopes",
    firstname: "Maria",
    lastname: "Lopes",
    role: { name: "agent" },
    ...overrides,
  };
}

function team(overrides = {}) {
  return {
    id: 11,
    name: "Billing",
    description: "Refunds and invoices",
    members: [{ id: 7, name: "Maria Lopes" }],
    ...overrides,
  };
}

/** A paginated list response. */
function page(data, nextCursor = null) {
  return { data, object: "list", meta: { prev_cursor: null, next_cursor: nextCursor } };
}

module.exports = { customer, message, ticket, user, team, page };
