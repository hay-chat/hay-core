/**
 * Help Scout API objects in the shapes the docs show (trimmed to the fields the
 * tools read). No real data.
 */

function conversation(overrides = {}) {
  return {
    id: 2391938111,
    number: 1234,
    subject: "Where is my refund?",
    status: "active",
    state: "published",
    mailboxId: 85,
    assignee: { id: 4, type: "user", first: "Ana", last: "Lima", email: "ana@store.test" },
    primaryCustomer: {
      id: 100,
      type: "customer",
      first: "Vernon",
      last: "Bear",
      email: "bear@acme.test",
    },
    tags: [{ id: 1, tag: "refund", color: "#929499" }],
    createdAt: "2026-11-30T10:00:00Z",
    closedAt: null,
    userUpdatedAt: "2026-12-01T09:00:00Z",
    customerWaitingSince: { time: "2026-12-01T09:00:00Z", friendly: "6 days ago" },
    preview: "Internal: customer is upset",
    _links: { web: { href: "https://secure.helpscout.net/conversation/2391938111/1234/" } },
    _embedded: {
      threads: [
        {
          id: 3,
          type: "note",
          state: "published",
          body: "<p>Customer is upset, offer 10%</p>",
          createdBy: { id: 4, type: "user", first: "Ana", last: "Lima" },
          createdAt: "2026-12-01T09:00:00Z",
        },
        {
          id: 2,
          type: "message",
          state: "published",
          body: "<p>Hi Vernon,<br>we are on it.</p>",
          createdBy: { id: 4, type: "user", first: "Ana", last: "Lima" },
          createdAt: "2026-11-30T12:00:00Z",
        },
        {
          id: 1,
          type: "customer",
          state: "published",
          body: "<div>Where is my refund &amp; why?</div>",
          createdBy: { id: 100, type: "customer", first: "Vernon", last: "Bear" },
          createdAt: "2026-11-30T10:00:00Z",
        },
      ],
    },
    ...overrides,
  };
}

function customer(overrides = {}) {
  return {
    id: 100,
    firstName: "Vernon",
    lastName: "Bear",
    jobTitle: "CEO",
    organization: "Acme, Inc",
    location: "Dallas",
    conversationCount: 3,
    createdAt: "2026-01-23T12:34:12Z",
    background: "Difficult customer",
    _embedded: {
      emails: [{ id: 1, value: "bear@acme.test", type: "work" }],
      phones: [{ id: 2, value: "+1 555 0100", type: "work" }],
    },
    ...overrides,
  };
}

const mailboxes = (list = [{ id: 85, name: "Support", email: "support@store.test" }]) => ({
  _embedded: { mailboxes: list },
  page: { number: 1, size: 50, totalElements: list.length, totalPages: 1 },
});

const users = (list) => ({
  _embedded: { users: list },
  page: { number: 1, size: 50, totalElements: list.length, totalPages: 1 },
});

const conversationList = (list) => ({
  _embedded: { conversations: list },
  page: { number: 1, size: 25, totalElements: list.length, totalPages: 1 },
});

module.exports = { conversation, customer, mailboxes, users, conversationList };
