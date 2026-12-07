/**
 * Pipedrive objects cut down from the response examples in the official OpenAPI
 * specs (developers.pipedrive.com/docs/api/v1/openapi.yaml and openapi-v2.yaml),
 * plus a route table for a small account: Ana Lima at Acme Ltd with one open deal.
 */

const PERSON_ID = 1;
const ORG_ID = 10;
const DEAL_ID = 100;
const LEAD_ID = "adf21080-0e10-11eb-879b-05d71fb426ec";

const ok = (data, additional_data = null) => ({ success: true, data, additional_data });

function person(overrides = {}) {
  return {
    id: PERSON_ID,
    name: "Ana Lima",
    first_name: "Ana",
    last_name: "Lima",
    owner_id: 7,
    org_id: ORG_ID,
    emails: [{ value: "ana@acme.com", primary: true, label: "work" }],
    phones: [{ value: "+55 11 98765-4321", primary: true, label: "mobile" }],
    is_deleted: false,
    visible_to: 3,
    ...overrides,
  };
}

/** A /persons/search item (emails and phones are plain strings there). */
function searchItem(overrides = {}) {
  return {
    id: PERSON_ID,
    type: "person",
    name: "Ana Lima",
    emails: ["ana@acme.com"],
    phones: ["+55 11 98765-4321"],
    visible_to: 3,
    owner: { id: 7 },
    organization: { id: ORG_ID, name: "Acme Ltd", address: null },
    custom_fields: [],
    notes: [],
    ...overrides,
  };
}

const searchResult = (items) => ok({ items: items.map((item) => ({ result_score: 0.9, item })) });

function organization(overrides = {}) {
  return {
    id: ORG_ID,
    name: "Acme Ltd",
    owner_id: 7,
    address: { value: "Rua Augusta 100, São Paulo" },
    website: "https://acme.example",
    is_deleted: false,
    ...overrides,
  };
}

const PIPELINES = [
  { id: 2, name: "Partners", order_nr: 2, is_deleted: false },
  { id: 1, name: "Sales", order_nr: 1, is_deleted: false },
];

const STAGES = [
  { id: 11, name: "Qualified", pipeline_id: 1, order_nr: 1, is_deleted: false },
  { id: 12, name: "Proposal made", pipeline_id: 1, order_nr: 2, is_deleted: false },
  { id: 13, name: "Negotiations started", pipeline_id: 1, order_nr: 3, is_deleted: false },
  { id: 21, name: "Intro call", pipeline_id: 2, order_nr: 1, is_deleted: false },
];

function deal(overrides = {}) {
  return {
    id: DEAL_ID,
    title: "Acme – annual plan",
    status: "open",
    pipeline_id: 1,
    stage_id: 11,
    value: 1200,
    currency: "EUR",
    person_id: PERSON_ID,
    org_id: ORG_ID,
    owner_id: 7,
    expected_close_date: "2027-01-31",
    update_time: "2026-12-01T10:00:00Z",
    is_deleted: false,
    ...overrides,
  };
}

function lead(overrides = {}) {
  return {
    id: LEAD_ID,
    title: "Acme Ltd – chat inquiry",
    person_id: PERSON_ID,
    organization_id: ORG_ID,
    is_archived: false,
    value: null,
    add_time: "2026-12-07T10:00:00.000Z",
    ...overrides,
  };
}

const ACTIVITY_TYPES = [
  { id: 1, name: "Call", key_string: "call", active_flag: true },
  { id: 2, name: "Meeting", key_string: "meeting", active_flag: true },
  { id: 3, name: "Task", key_string: "task", active_flag: true },
  { id: 4, name: "Email", key_string: "email", active_flag: true },
  { id: 5, name: "Lunch", key_string: "lunch", active_flag: false },
];

/**
 * Read routes for the account above. Pass `extra` routes first so a test can
 * override any of them (the harness takes the first match).
 */
function accountRoutes(extra = []) {
  return [
    ...extra,
    {
      path: "/api/v2/persons/search",
      reply: ({ query }) => {
        const term = query.get("term");
        const field = query.get("fields");
        if (field === "email" && term === "ana@acme.com") return searchResult([searchItem()]);
        if (field === "phone" && term.replace(/\D/g, "").endsWith("987654321")) {
          return searchResult([searchItem()]);
        }
        return searchResult([]);
      },
    },
    { path: `/api/v2/persons/${PERSON_ID}`, reply: () => ok(person()) },
    { path: `/api/v2/organizations/${ORG_ID}`, reply: () => ok(organization()) },
    { path: "/api/v2/organizations/search", reply: () => searchResult([]) },
    { path: "/api/v2/pipelines", reply: () => ok(PIPELINES) },
    { path: "/api/v2/stages", reply: () => ok(STAGES) },
    { path: "/api/v2/deals", reply: () => ok([deal()]) },
    { path: `/api/v2/deals/${DEAL_ID}`, reply: () => ok(deal()) },
    { path: "/api/v1/leads", reply: () => ok([]) },
    { path: `/api/v1/leads/${LEAD_ID}`, reply: () => ok(lead()) },
    {
      path: "/api/v2/activities",
      reply: () =>
        ok([
          {
            id: 5,
            subject: "Send proposal",
            type: "task",
            due_date: "2026-12-09",
            due_time: "15:00:00",
            deal_id: DEAL_ID,
          },
        ]),
    },
    {
      path: "/api/v1/notes",
      reply: () =>
        ok([
          {
            id: 9,
            add_time: "2026-12-01 09:00:00",
            deal_id: DEAL_ID,
            content: "<p>Wants <b>20</b> seats &amp; SSO</p>",
          },
        ]),
    },
    { path: "/api/v1/activityTypes", reply: () => ok(ACTIVITY_TYPES) },
  ];
}

module.exports = {
  PERSON_ID,
  ORG_ID,
  DEAL_ID,
  LEAD_ID,
  ok,
  person,
  searchItem,
  searchResult,
  organization,
  deal,
  lead,
  PIPELINES,
  STAGES,
  ACTIVITY_TYPES,
  accountRoutes,
};
