/**
 * Intercom objects cut down from the API 2.18 reference examples
 * (developers.intercom.com/docs/references/rest-api/api.intercom.io).
 */

const ME = { type: "admin", id: "991267459", name: "Hay Bot", email: "bot@store.test" };

function contact(overrides = {}) {
  return {
    type: "contact",
    id: "6762f14a1bb69f9f2193bbb3",
    role: "user",
    email: "ana@example.com",
    phone: "+351912345678",
    name: "Ana Silva",
    external_id: "70",
    created_at: 1734537460,
    last_seen_at: 1734600000,
    location: { type: "location", country: "Portugal", region: "Lisbon", city: "Lisbon" },
    custom_attributes: { plan: "pro" },
    tags: { type: "list", data: [{ type: "tag", id: "1", url: "/tags/1" }] },
    companies: { type: "list", data: [] },
    ...overrides,
  };
}

function conversation(overrides = {}) {
  return {
    type: "conversation",
    id: "215467893",
    title: null,
    created_at: 1734537460,
    updated_at: 1734600000,
    waiting_since: 1734600000,
    snoozed_until: null,
    state: "open",
    open: true,
    priority: "none",
    admin_assignee_id: 0,
    team_assignee_id: 5017691,
    source: {
      type: "conversation",
      subject: "",
      body: "<p>My mug arrived broken</p>",
      author: { type: "user", id: "6762f14a1bb69f9f2193bbb3", name: "Ana Silva" },
    },
    contacts: {
      type: "contact.list",
      contacts: [{ type: "contact", id: "6762f14a1bb69f9f2193bbb3", email: "ana@example.com" }],
    },
    tags: { type: "tag.list", tags: [{ type: "tag", id: "123456", name: "refund" }] },
    ticket: null,
    conversation_parts: {
      type: "conversation_part.list",
      conversation_parts: [
        {
          type: "conversation_part",
          id: "1",
          part_type: "comment",
          body: "Sorry to hear that! Can you send a photo?",
          created_at: 1734537500,
          author: { type: "admin", id: "991267459", name: "Maria" },
        },
        {
          type: "conversation_part",
          id: "2",
          part_type: "note",
          body: "Customer had two broken items last month",
          created_at: 1734537600,
          author: { type: "admin", id: "991267459", name: "Maria" },
        },
        {
          type: "conversation_part",
          id: "3",
          part_type: "assignment",
          body: null,
          created_at: 1734537700,
          author: { type: "admin", id: "991267459", name: "Maria" },
        },
      ],
    },
    ...overrides,
  };
}

const TEAMS = {
  type: "team.list",
  teams: [
    { type: "team", id: "5017691", name: "Support", admin_ids: [991267459, 42] },
    { type: "team", id: "5017692", name: "Billing", admin_ids: [42] },
  ],
};

const ADMINS = {
  type: "admin.list",
  admins: [
    {
      type: "admin",
      id: "991267459",
      name: "Maria Silva",
      email: "maria@store.test",
      has_inbox_seat: true,
    },
    {
      type: "admin",
      id: "42",
      name: "João Souza",
      email: "joao@store.test",
      away_mode_enabled: true,
      has_inbox_seat: true,
    },
  ],
};

const TAGS = { type: "list", data: [{ type: "tag", id: "102", name: "Refund" }] };

function article(overrides = {}) {
  return {
    id: "55",
    type: "article",
    title: "How to request a refund",
    description: "Refunds within 30 days",
    body: "<p>Open your order and click <b>Request refund</b>.</p><p>Refunds take 5 days.</p>",
    state: "published",
    url: "https://help.store.test/en/articles/55-how-to-request-a-refund",
    updated_at: 1734537306,
    ...overrides,
  };
}

module.exports = { ME, contact, conversation, TEAMS, ADMINS, TAGS, article };
