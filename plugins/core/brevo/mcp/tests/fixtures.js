/**
 * A small Brevo account: one contact (Ana), three lists, a handful of contact
 * attributes, one pipeline and one deal. `accountRoutes(state)` serves the reads
 * the tools make; tests add the write routes they expect and inspect `calls`.
 */

const ANA = {
  id: 7,
  email: "ana@example.com",
  emailBlacklisted: false,
  smsBlacklisted: false,
  createdAt: "2026-01-10T10:00:00.000Z",
  modifiedAt: "2026-03-01T10:00:00.000Z",
  attributes: { FIRSTNAME: "Ana", LASTNAME: "Souza", SMS: "+5511912345678", COMPANY: "Acme" },
  listIds: [1],
  listUnsubscribed: [2],
  statistics: {},
};

const LISTS = [
  { id: 1, name: "Newsletter", folderId: 1 },
  { id: 2, name: "Product updates", folderId: 1 },
  { id: 3, name: "Partners", folderId: 1 },
];

const ATTRIBUTES = [
  { name: "EMAIL", category: "normal", type: "text" },
  { name: "FIRSTNAME", category: "normal", type: "text" },
  { name: "LASTNAME", category: "normal", type: "text" },
  { name: "SMS", category: "normal", type: "text" },
  { name: "COMPANY", category: "normal", type: "text" },
  { name: "BIRTHDAY", category: "normal", type: "date" },
  { name: "SEATS", category: "normal", type: "float" },
  { name: "VIP", category: "normal", type: "boolean" },
  {
    name: "PLAN",
    category: "category",
    enumeration: [
      { value: 1, label: "Free", valueStr: "1" },
      { value: 2, label: "Pro", valueStr: "2" },
    ],
  },
  {
    name: "INTERESTS",
    category: "normal",
    type: "multiple-choice",
    multiCategoryOptions: ["Shoes", "Bags"],
  },
  { name: "TOTAL_SPENT", category: "calculated", type: "float" },
];

const PIPELINES = [
  {
    pipeline: "p1",
    pipeline_name: "Sales",
    stages: [
      { id: "s1", name: "New" },
      { id: "s2", name: "Demo scheduled" },
      { id: "s3", name: "Won" },
    ],
  },
];

const DEALS = [
  {
    id: "d50",
    attributes: { deal_name: "Annual plan", pipeline: "p1", deal_stage: "s1", amount: 1200 },
    linkedContactsIds: [7],
  },
];

/** Fresh mutable account state for one test. */
function account(overrides = {}) {
  return {
    contacts: [JSON.parse(JSON.stringify(ANA))],
    deals: DEALS.map((d) => JSON.parse(JSON.stringify(d))),
    pipelines: PIPELINES,
    ...overrides,
  };
}

/** Read routes for `state` (paths are relative to /v3, decoded). */
function accountRoutes(state) {
  return [
    { path: "/contacts/lists", reply: () => ({ lists: LISTS, count: LISTS.length }) },
    { path: "/contacts/attributes", reply: () => ({ attributes: ATTRIBUTES }) },
    {
      path: /^\/contacts\/[^/]+@[^/]+$/,
      reply: ({ path, query }) => {
        requireEmailIdentifier(query);
        const email = path.slice("/contacts/".length);
        const contact = state.contacts.find((c) => c.email === email);
        if (!contact)
          return {
            status: 404,
            body: { code: "document_not_found", message: "Contact does not exist" },
          };
        return contact;
      },
    },
    { path: "/crm/pipeline/details/all", reply: () => state.pipelines },
    {
      path: "/crm/deals",
      reply: ({ query }) => {
        const contactId = Number(query.get("filters[linkedContactsIds]"));
        return { items: state.deals.filter((d) => d.linkedContactsIds.includes(contactId)) };
      },
    },
  ];
}

function requireEmailIdentifier(query) {
  if (query.get("identifierType") !== "email_id") {
    throw new Error("contact lookups must say identifierType=email_id");
  }
}

module.exports = { ANA, LISTS, ATTRIBUTES, PIPELINES, DEALS, account, accountRoutes };
