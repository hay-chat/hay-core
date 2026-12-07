/**
 * Attio-shaped records and a default route table: one workspace with Ana Lima
 * (ana@acme.com, +55 11 98765-4321) at Acme Ltd (acme.com), one open deal,
 * a deal stage board, an "Inbound leads" list of people with stages and a
 * "Target accounts" list of companies.
 */

const PERSON_ID = "p-ana";
const COMPANY_ID = "c-acme";
const DEAL_ID = "d-annual";
const LIST_ID = "l-inbound";
const COMPANY_LIST_ID = "l-accounts";
const SELF_MEMBER = "wm-owner";

const ok = (data) => ({ data });

function person({
  id = PERSON_ID,
  name = "Ana Lima",
  emails = ["ana@acme.com"],
  phones = ["+5511987654321"],
  companyId = COMPANY_ID,
  jobTitle,
} = {}) {
  return {
    id: { workspace_id: "w", object_id: "people", record_id: id },
    web_url: `https://app.attio.com/acme/person/${id}`,
    values: {
      name: name ? [{ first_name: name.split(" ")[0], last_name: "", full_name: name }] : [],
      email_addresses: emails.map((e) => ({ email_address: e, original_email_address: e })),
      phone_numbers: phones.map((p) => ({
        original_phone_number: p,
        normalized_phone_number: p,
        country_code: "BR",
      })),
      company: companyId ? [{ target_object: "companies", target_record_id: companyId }] : [],
      job_title: jobTitle ? [{ value: jobTitle }] : [],
    },
  };
}

function company({ id = COMPANY_ID, name = "Acme Ltd", domains = ["acme.com"] } = {}) {
  return {
    id: { workspace_id: "w", object_id: "companies", record_id: id },
    web_url: `https://app.attio.com/acme/company/${id}`,
    values: {
      name: [{ value: name }],
      domains: domains.map((d) => ({ domain: d, root_domain: d })),
    },
  };
}

function deal({
  id = DEAL_ID,
  name = "Acme – annual plan",
  stage = "In Progress",
  value = 1200,
  people = [PERSON_ID],
  owner = "wm-sales",
} = {}) {
  return {
    id: { workspace_id: "w", object_id: "deals", record_id: id },
    web_url: `https://app.attio.com/acme/deal/${id}`,
    values: {
      name: [{ value: name }],
      stage: [{ status: { title: stage, is_archived: false } }],
      value: value === null ? [] : [{ currency_value: value, currency_code: "USD" }],
      owner: owner
        ? [{ referenced_actor_type: "workspace-member", referenced_actor_id: owner }]
        : [],
      associated_people: people.map((p) => ({ target_object: "people", target_record_id: p })),
      associated_company: [{ target_object: "companies", target_record_id: COMPANY_ID }],
    },
  };
}

const status = (title, id = title) => ({ id: { status_id: id }, title, is_archived: false });
const DEAL_STAGES = ["Lead", "In Progress", "Won 🎉", "Lost"].map((t) => status(t));

const LISTS = [
  {
    id: { list_id: LIST_ID },
    api_slug: "inbound_leads",
    name: "Inbound leads",
    parent_object: ["people"],
  },
  {
    id: { list_id: COMPANY_LIST_ID },
    api_slug: "target_accounts",
    name: "Target accounts",
    parent_object: ["companies"],
  },
];

/** Does a people query filter match this person? (email or phone ends_with) */
function matchesPersonFilter(filter, p) {
  if (typeof filter.email_addresses === "string") {
    return p.values.email_addresses.some((e) => e.email_address === filter.email_addresses);
  }
  const ends = filter.phone_numbers?.phone_number?.$ends_with;
  if (ends) {
    return p.values.phone_numbers.some((n) =>
      n.normalized_phone_number.replace(/\D/g, "").endsWith(ends),
    );
  }
  return false;
}

/**
 * The default workspace. `overrides` come first, so a test can replace any
 * route; `people` replaces who exists.
 */
function routes(overrides = [], { people = [person()], deals = [deal()], entries = [] } = {}) {
  return [
    ...overrides,
    {
      method: "POST",
      path: "/v2/objects/people/records/query",
      reply: ({ body }) => ok(people.filter((p) => matchesPersonFilter(body.filter, p))),
    },
    {
      path: /^\/v2\/objects\/people\/records\/[^/]+$/,
      reply: ({ path }) => {
        const found = people.find((p) => path.endsWith(`/${p.id.record_id}`));
        return found
          ? ok(found)
          : {
              status: 404,
              body: {
                status_code: 404,
                type: "invalid_request_error",
                code: "not_found",
                message: "Record not found.",
              },
            };
      },
    },
    { path: `/v2/objects/companies/records/${COMPANY_ID}`, reply: () => ok(company()) },
    {
      method: "POST",
      path: "/v2/objects/companies/records/query",
      reply: ({ body }) => ok(body.filter.domains === "acme.com" ? [company()] : []),
    },
    {
      method: "POST",
      path: "/v2/objects/deals/records/query",
      reply: ({ body }) =>
        ok(
          deals.filter((d) =>
            d.values.associated_people.some(
              (r) => r.target_record_id === body.filter.associated_people.target_record_id,
            ),
          ),
        ),
    },
    {
      path: /^\/v2\/objects\/deals\/records\/[^/]+$/,
      reply: ({ path }) => {
        const found = deals.find((d) => path.endsWith(`/${d.id.record_id}`));
        return found
          ? ok(found)
          : {
              status: 404,
              body: {
                status_code: 404,
                type: "invalid_request_error",
                code: "not_found",
                message: "Record not found.",
              },
            };
      },
    },
    { path: "/v2/objects/deals/attributes/stage/statuses", reply: () => ok(DEAL_STAGES) },
    {
      path: /^\/v2\/objects\/(people|companies)\/records\/[^/]+\/entries$/,
      reply: () => ok(entries),
    },
    { path: "/v2/lists", reply: () => ok(LISTS) },
    {
      path: `/v2/lists/${LIST_ID}/attributes`,
      reply: () => ok([{ api_slug: "lead_stage", type: "status", is_archived: false }]),
    },
    {
      path: `/v2/lists/${LIST_ID}/attributes/lead_stage/statuses`,
      reply: () => ok(["New", "Contacted", "Qualified"].map((t) => status(t))),
    },
    { path: `/v2/lists/${COMPANY_LIST_ID}/attributes`, reply: () => ok([]) },
    {
      path: "/v2/self",
      reply: () => ({
        active: true,
        workspace_id: "w",
        authorized_by_workspace_member_id: SELF_MEMBER,
      }),
    },
  ];
}

module.exports = {
  PERSON_ID,
  COMPANY_ID,
  DEAL_ID,
  LIST_ID,
  COMPANY_LIST_ID,
  SELF_MEMBER,
  ok,
  person,
  company,
  deal,
  routes,
};
