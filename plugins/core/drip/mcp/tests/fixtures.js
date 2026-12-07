/**
 * Response bodies shaped like the examples in Drip's API reference
 * (https://developer.drip.com/#subscribers).
 */

const ACCOUNT = "9999999";
const BASE = `/v2/${ACCOUNT}`;

function subscriber(overrides = {}) {
  return {
    id: "z1togz2hcjrkpp5treip",
    status: "active",
    email: "ana@example.com",
    first_name: "Ana",
    last_name: "Souza",
    city: "Los Angeles",
    state: "CA",
    country: "US",
    phone: "555-555-5555",
    eu_consent: "granted",
    time_zone: "America/Los_Angeles",
    visitor_uuid: "sa8f7sdf78sdsdahf788d7asf8sd",
    deliverable: true,
    custom_fields: { shirt_size: "Medium", empty_field: "" },
    tags: ["Customer", "SEO"],
    ip_address: "111.111.111.11",
    user_agent: "Chrome/36.0.1985.143",
    prospect: true,
    lead_score: 72,
    lifetime_value: 10050,
    created_at: "2013-06-21T10:31:58Z",
    href: `https://api.getdrip.com/v2/${ACCOUNT}/subscribers/z1togz2hcjrkpp5treip`,
    links: { account: ACCOUNT },
    ...overrides,
  };
}

const subscribersBody = (s) => ({ links: {}, subscribers: [s] });

const NOT_FOUND = {
  status: 404,
  body: {
    errors: [{ code: "not_found_error", message: "The resource you requested was not found" }],
  },
};

const UNAUTHORIZED = {
  status: 401,
  body: { errors: [{ code: "authentication_error", message: "Unauthorized" }] },
};

const RATE_LIMITED = {
  status: 429,
  body: { message: "API rate limit exceeded. Please try again in an hour." },
};

const FIELDS = { custom_field_identifiers: ["shirt_size", "favorite_color"] };

const CAMPAIGNS = {
  links: {},
  meta: { page: 1, count: 3, total_pages: 1, total_count: 3 },
  campaigns: [
    { id: "111", name: "Welcome series", status: "active" },
    { id: "112", name: "Welcome series VIP", status: "active" },
    { id: "113", name: "Winback", status: "active" },
  ],
};

const WORKFLOWS = {
  links: {},
  meta: { page: 1, count: 1, total_pages: 1, total_count: 1 },
  workflows: [{ id: "222", name: "Post-purchase follow-up", status: "active" }],
};

module.exports = {
  ACCOUNT,
  BASE,
  subscriber,
  subscribersBody,
  NOT_FOUND,
  UNAUTHORIZED,
  RATE_LIMITED,
  FIELDS,
  CAMPAIGNS,
  WORKFLOWS,
};
