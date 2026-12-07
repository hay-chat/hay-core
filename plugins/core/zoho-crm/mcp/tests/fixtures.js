/**
 * Zoho CRM objects cut down from the response examples in the API v8 docs
 * (zoho.com/crm/developer/docs/api/v8: search-records, get-related-records,
 * field-meta, get-org-data, insert-records, create-notes), plus a route table
 * for a small account: Ana Lima, a contact at Acme Ltd with one open deal, and
 * Bruno Costa, a lead.
 */

const CONTACT_ID = "4876876000000001001";
const ACCOUNT_ID = "4876876000000002001";
const DEAL_ID = "4876876000000003001";
const LEAD_ID = "4876876000000004001";

function contact(overrides = {}) {
  return {
    id: CONTACT_ID,
    First_Name: "Ana",
    Last_Name: "Lima",
    Full_Name: "Ana Lima",
    Email: "ana@acme.com",
    Secondary_Email: null,
    Phone: "+55 11 98765-4321",
    Mobile: null,
    Title: "Head of Operations",
    Account_Name: { name: "Acme Ltd", id: ACCOUNT_ID },
    Mailing_City: "São Paulo",
    Mailing_Country: "Brazil",
    Owner: { name: "Patricia Boyle", id: "4876876000000225013", email: "p.boyle@zylker.com" },
    ...overrides,
  };
}

function lead(overrides = {}) {
  return {
    id: LEAD_ID,
    First_Name: "Bruno",
    Last_Name: "Costa",
    Full_Name: "Bruno Costa",
    Email: "bruno@beta.io",
    Phone: "+351 912 345 678",
    Company: "Beta Lda",
    Lead_Status: "Contacted",
    Lead_Source: "Chat",
    Owner: { name: "Patricia Boyle", id: "4876876000000225013" },
    ...overrides,
  };
}

function deal(overrides = {}) {
  return {
    id: DEAL_ID,
    Deal_Name: "Acme – annual plan",
    Stage: "Qualification",
    Pipeline: { name: "Standard (Standard)", id: "4876876000000006001" },
    Amount: 1200,
    Closing_Date: "2027-01-15",
    Contact_Name: { name: "Ana Lima", id: CONTACT_ID },
    Account_Name: { name: "Acme Ltd", id: ACCOUNT_ID },
    Owner: { name: "Patricia Boyle", id: "4876876000000225013" },
    ...overrides,
  };
}

const page = (data) => ({
  data,
  info: { per_page: 10, count: data.length, page: 1, more_records: false },
});

const success = (id) => ({
  data: [
    {
      code: "SUCCESS",
      details: {
        Modified_Time: "2026-12-07T10:00:00+00:00",
        Created_Time: "2026-12-07T10:00:00+00:00",
        id,
      },
      message: "record added",
      status: "success",
    },
  ],
});

const updated = (id) => ({
  data: [{ code: "SUCCESS", details: { id }, message: "record updated", status: "success" }],
});

const stageField = {
  fields: [
    { api_name: "Deal_Name", data_type: "text" },
    {
      api_name: "Stage",
      display_label: "Stage",
      data_type: "picklist",
      pick_list_values: [
        { display_value: "-None-", actual_value: "-None-", sequence_number: 0, type: "used" },
        {
          display_value: "Qualification",
          actual_value: "Qualification",
          sequence_number: 1,
          type: "used",
          id: "s1",
        },
        {
          display_value: "Needs Analysis",
          actual_value: "Needs Analysis",
          sequence_number: 2,
          type: "used",
          id: "s2",
        },
        {
          display_value: "Proposal/Price Quote",
          actual_value: "Proposal/Price Quote",
          sequence_number: 3,
          type: "used",
          id: "s3",
        },
        {
          display_value: "Negotiation/Review",
          actual_value: "Negotiation/Review",
          sequence_number: 4,
          type: "used",
          id: "s4",
        },
        {
          display_value: "Closed Won",
          actual_value: "Closed Won",
          sequence_number: 5,
          type: "used",
          id: "s5",
        },
        {
          display_value: "Closed Lost",
          actual_value: "Closed Lost",
          sequence_number: 6,
          type: "used",
          id: "s6",
        },
        {
          display_value: "Old stage",
          actual_value: "Old stage",
          sequence_number: 7,
          type: "unused",
          id: "s7",
        },
      ],
    },
  ],
};

const org = {
  org: [
    { company_name: "Acme CRM", time_zone: "America/Sao_Paulo", currency: "Brazilian Real - BRL" },
  ],
};

const NO_CONTENT = { status: 204, body: null };

/**
 * Route table for the account. `opts` replaces parts:
 *   contacts: Contacts search result ([] → 204), leads: Leads search result,
 *   deals: the contact's deals, notes: the record's notes.
 */
function accountRoutes(opts = {}) {
  const contacts = opts.contacts ?? [contact()];
  const leads = opts.leads ?? [];
  const deals = opts.deals ?? [deal()];
  const notes = opts.notes ?? [];
  const matching = (records, query) => {
    const email = query.get("email");
    const phone = query.get("phone");
    return records.filter((r) => {
      if (email) return [r.Email, r.Secondary_Email].some((e) => e && e.toLowerCase() === email);
      if (phone) {
        const d = phone.replace(/\D/g, "");
        return [r.Phone, r.Mobile].some((p) => p && p.replace(/\D/g, "").endsWith(d.slice(-8)));
      }
      return false;
    });
  };
  const listOr204 = (data) => (data.length ? page(data) : NO_CONTENT);
  return [
    // Overrides first: the first matching route answers.
    ...(opts.extra ?? []),
    { path: "/crm/v8/Contacts/search", reply: ({ query }) => listOr204(matching(contacts, query)) },
    { path: "/crm/v8/Leads/search", reply: ({ query }) => listOr204(matching(leads, query)) },
    { path: "/crm/v8/Accounts/search", reply: () => opts.accounts ?? NO_CONTENT },
    { path: /^\/crm\/v8\/Contacts\/\d+\/Deals$/, reply: () => listOr204(deals) },
    { path: /^\/crm\/v8\/(Contacts|Leads)\/\d+\/Notes$/, reply: () => listOr204(notes) },
    {
      path: /^\/crm\/v8\/Contacts\/\d+$/,
      reply: ({ path }) => {
        const found = contacts.find((c) => path.endsWith(`/${c.id}`));
        return found ? { data: [found] } : NO_CONTENT;
      },
    },
    {
      path: /^\/crm\/v8\/Leads\/\d+$/,
      reply: ({ path }) => {
        const found = leads.find((l) => path.endsWith(`/${l.id}`));
        return found ? { data: [found] } : NO_CONTENT;
      },
    },
    { path: "/crm/v8/settings/fields", reply: () => stageField },
    { path: "/crm/v8/org", reply: () => org },
    { method: "POST", path: "/crm/v8/Leads", reply: () => success("4876876000000009001") },
    { method: "POST", path: "/crm/v8/Accounts", reply: () => success("4876876000000009002") },
    { method: "POST", path: "/crm/v8/Deals", reply: () => success("4876876000000009003") },
    { method: "POST", path: "/crm/v8/Notes", reply: () => success("4876876000000009004") },
    { method: "POST", path: "/crm/v8/Tasks", reply: () => success("4876876000000009005") },
    {
      method: "PUT",
      path: /^\/crm\/v8\/(Contacts|Leads|Deals)\/\d+$/,
      reply: ({ path }) => updated(path.split("/").pop()),
    },
  ];
}

module.exports = {
  CONTACT_ID,
  ACCOUNT_ID,
  DEAL_ID,
  LEAD_ID,
  contact,
  lead,
  deal,
  page,
  success,
  stageField,
  org,
  NO_CONTENT,
  accountRoutes,
};
