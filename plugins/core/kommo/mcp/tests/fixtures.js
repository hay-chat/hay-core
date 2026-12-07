/**
 * Kommo objects cut down from the response examples in the official API
 * reference (developers.kommo.com/reference: contacts-list, get-contact,
 * leads-list, pipelines-list, account-parameters, add-contacts, add-notes,
 * add-tasks), plus a route table for a small account: Ana Lima with one open
 * and one won lead, and Bob with a lead of his own.
 */

const { digits } = require("@hay/plugin-sdk/identity");

const ANA_ID = 1;
const BOB_ID = 3;
const OPEN_LEAD_ID = 100;
const WON_LEAD_ID = 101;
const BOB_LEAD_ID = 300;
const PIPELINE_ID = 6950551;
const STAGE = { incoming: 58141803, initial: 58141807, proposal: 58141811 };

const links = (href) => ({ self: { href: `https://acme.kommo.com${href}` } });

function contact(overrides = {}) {
  return {
    id: ANA_ID,
    name: "Ana Lima",
    first_name: "Ana",
    last_name: "Lima",
    responsible_user_id: 504141,
    group_id: 0,
    created_at: 1582117331,
    updated_at: 1590943929,
    is_deleted: false,
    custom_fields_values: [
      {
        field_id: 3,
        field_name: "Phone",
        field_code: "PHONE",
        field_type: "multitext",
        values: [{ value: "+55 11 98765-4321", enum_id: 1, enum_code: "WORK" }],
      },
      {
        field_id: 5,
        field_name: "Email",
        field_code: "EMAIL",
        field_type: "multitext",
        values: [{ value: "ana@acme.com", enum_id: 3, enum_code: "WORK" }],
      },
    ],
    account_id: 28805383,
    _links: links(`/api/v4/contacts/${ANA_ID}`),
    _embedded: {
      tags: [],
      companies: [{ id: 10 }],
      leads: [
        { id: OPEN_LEAD_ID, _links: links(`/api/v4/leads/${OPEN_LEAD_ID}`) },
        { id: WON_LEAD_ID, _links: links(`/api/v4/leads/${WON_LEAD_ID}`) },
      ],
    },
    ...overrides,
  };
}

function bob() {
  return contact({
    id: BOB_ID,
    name: "Bob Boss",
    responsible_user_id: 504142,
    custom_fields_values: [
      {
        field_id: 5,
        field_code: "EMAIL",
        field_type: "multitext",
        values: [{ value: "boss@acme.com", enum_code: "WORK" }],
      },
    ],
    _embedded: { tags: [], companies: [], leads: [{ id: BOB_LEAD_ID }] },
  });
}

function lead(overrides = {}) {
  return {
    id: OPEN_LEAD_ID,
    name: "Acme – annual plan",
    price: 1200,
    responsible_user_id: 504200,
    group_id: 0,
    status_id: STAGE.initial,
    pipeline_id: PIPELINE_ID,
    loss_reason_id: null,
    created_at: 1608905348,
    updated_at: 1608905348,
    closed_at: null,
    is_deleted: false,
    custom_fields_values: null,
    account_id: 28805383,
    _links: links(`/api/v4/leads/${overrides.id ?? OPEN_LEAD_ID}`),
    _embedded: { tags: [], companies: [], contacts: [{ id: ANA_ID, is_main: true }] },
    ...overrides,
  };
}

const wonLead = () =>
  lead({ id: WON_LEAD_ID, name: "Acme – onboarding", status_id: 142, closed_at: 1609905348 });
const bobLead = () =>
  lead({
    id: BOB_LEAD_ID,
    name: "Bob – consulting",
    _embedded: { contacts: [{ id: BOB_ID, is_main: true }] },
  });

function status(id, name, sort, type = 0) {
  return {
    id,
    name,
    sort,
    is_editable: type === 0,
    pipeline_id: PIPELINE_ID,
    color: "#99ccff",
    type,
  };
}

function pipelines() {
  return {
    _total_items: 3,
    _links: links("/api/v4/leads/pipelines"),
    _embedded: {
      pipelines: [
        {
          id: 7000,
          name: "Partners",
          sort: 2,
          is_main: false,
          is_unsorted_on: false,
          is_archive: false,
          _embedded: {
            statuses: [
              status(7001, "New partner", 10),
              status(142, "Closed - won", 10000),
              status(143, "Closed - lost", 11000),
            ],
          },
        },
        {
          id: PIPELINE_ID,
          name: "Sales",
          sort: 1,
          is_main: true,
          is_unsorted_on: true,
          is_archive: false,
          _embedded: {
            statuses: [
              status(STAGE.incoming, "Incoming leads", 10, 1),
              status(STAGE.initial, "Initial contact", 20),
              status(STAGE.proposal, "Proposal sent", 30),
              status(142, "Closed - won", 10000),
              status(143, "Closed - lost", 11000),
            ],
          },
        },
        {
          id: 8000,
          name: "Old",
          sort: 3,
          is_main: false,
          is_archive: true,
          _embedded: { statuses: [status(8001, "Old stage", 10)] },
        },
      ],
    },
  };
}

const account = () => ({
  id: 28805383,
  name: "Acme",
  subdomain: "acme",
  current_user_id: 504141,
  country: "BR",
  currency: "BRL",
  currency_symbol: "R$",
});

const NO_CONTENT = { status: 204, body: null };

/** True when the contact has a field value matching the Kommo `query` term. */
function matchesQuery(c, term) {
  const values = (c.custom_fields_values || []).flatMap((f) => f.values.map((v) => v.value));
  const t = String(term).toLowerCase();
  return values.some(
    (value) => value.toLowerCase().includes(t) || (digits(t) && digits(value).includes(digits(t))),
  );
}

/**
 * Route table for the account. `contacts` replaces who is in the CRM;
 * `extra` routes are matched first.
 */
function accountRoutes({
  contacts = [contact(), bob()],
  leads = [lead(), wonLead(), bobLead()],
  extra = [],
} = {}) {
  return [
    ...extra,
    { path: "/api/v4/account", reply: () => account() },
    { path: "/api/v4/leads/pipelines", reply: () => pipelines() },
    {
      path: "/api/v4/contacts",
      reply: ({ query }) => {
        const found = contacts.filter((c) => matchesQuery(c, query.get("query")));
        return found.length ? { _page: 1, _embedded: { contacts: found } } : NO_CONTENT;
      },
    },
    {
      path: /^\/api\/v4\/contacts\/\d+$/,
      reply: ({ path }) => {
        const found = contacts.find((c) => String(c.id) === path.split("/").pop());
        return found || { status: 404, body: { title: "Not found", status: 404 } };
      },
    },
    {
      path: "/api/v4/leads",
      reply: ({ query }) => {
        const ids = query.getAll("filter[id][]").map(Number);
        const found = leads.filter((l) => ids.includes(l.id));
        return found.length ? { _embedded: { leads: found } } : NO_CONTENT;
      },
    },
    {
      path: /^\/api\/v4\/leads\/\d+$/,
      reply: ({ path }) => leads.find((l) => String(l.id) === path.split("/").pop()) || NO_CONTENT,
    },
    {
      method: "POST",
      path: "/api/v4/contacts",
      reply: () => ({ _embedded: { contacts: [{ id: 2, is_deleted: false, request_id: "0" }] } }),
    },
    {
      method: "POST",
      path: "/api/v4/leads",
      reply: () => ({ _embedded: { leads: [{ id: 200, request_id: "0" }] } }),
    },
    {
      method: "PATCH",
      path: /^\/api\/v4\/leads\/\d+$/,
      reply: ({ path }) => ({ id: Number(path.split("/").pop()), updated_at: 1700000000 }),
    },
    {
      method: "POST",
      path: /^\/api\/v4\/(leads|contacts)\/notes$/,
      reply: ({ body }) => ({
        _embedded: { notes: [{ id: 555, entity_id: body[0].entity_id, request_id: "0" }] },
      }),
    },
    {
      method: "POST",
      path: "/api/v4/tasks",
      reply: () => ({ _embedded: { tasks: [{ id: 4745251, request_id: "0" }] } }),
    },
  ];
}

module.exports = {
  ANA_ID,
  BOB_ID,
  OPEN_LEAD_ID,
  WON_LEAD_ID,
  BOB_LEAD_ID,
  PIPELINE_ID,
  STAGE,
  contact,
  bob,
  lead,
  wonLead,
  bobLead,
  pipelines,
  account,
  accountRoutes,
};
