/**
 * A small ActiveCampaign account: one contact (Ana), three lists, two custom
 * fields, a few tags and one pipeline. `accountRoutes(state)` serves the reads
 * the tools make; tests add the write routes they expect and inspect `calls`.
 */

const ANA = {
  id: "7",
  email: "ana@example.com",
  firstName: "Ana",
  lastName: "Souza",
  phone: "+5511912345678",
  cdate: "2026-01-10T10:00:00-05:00",
};

const LISTS = [
  { id: "1", name: "Newsletter", stringid: "newsletter" },
  { id: "2", name: "Product updates", stringid: "product-updates" },
  { id: "3", name: "Partners", stringid: "partners" },
];

const FIELDS = [
  { id: "1", title: "Company", type: "text", perstag: "COMPANY" },
  { id: "2", title: "Birthday", type: "date", perstag: "BIRTHDAY" },
];

const TAGS = [
  { id: "10", tag: "vip", tagType: "contact" },
  { id: "11", tag: "trial-user", tagType: "contact" },
  { id: "12", tag: "vip-2024", tagType: "contact" },
];

const PIPELINES = [
  { id: "1", title: "Sales", currency: "usd", autoassign: "1", stages: ["1", "2", "3"] },
];
const STAGES = [
  { id: "2", title: "Demo scheduled", group: "1", order: "2" },
  { id: "1", title: "Lead", group: "1", order: "1" },
  { id: "3", title: "Proposal", group: "1", order: "3" },
];

const DEALS = [
  {
    id: "50",
    title: "Annual plan",
    value: "120000",
    currency: "usd",
    group: "1",
    stage: "1",
    status: "0",
  },
  {
    id: "51",
    title: "Pilot",
    value: "50000",
    currency: "usd",
    group: "1",
    stage: "3",
    status: "1",
  },
];

/** Fresh mutable account state for one test. */
function account(overrides = {}) {
  return {
    contacts: [{ ...ANA }],
    contactLists: [
      { list: "1", status: "1" },
      { list: "2", status: "2" },
    ],
    contactTags: [{ id: "900", contact: "7", tag: "10" }],
    fieldValues: [
      { field: "1", value: "Acme" },
      { field: "2", value: "" },
    ],
    deals: DEALS.map((d) => ({ ...d })),
    pipelines: PIPELINES,
    ...overrides,
  };
}

/** Read routes for `state` (paths are relative to /api/3). */
function accountRoutes(state) {
  return [
    {
      path: "/contacts",
      reply: ({ query }) => ({
        contacts: state.contacts.filter((c) => c.email === query.get("email")),
        meta: { total: "1" },
      }),
    },
    {
      path: /^\/contacts\/\d+$/,
      reply: ({ path }) => {
        const contact = state.contacts.find((c) => path.endsWith(`/${c.id}`));
        if (!contact) return { status: 404, body: { message: "No Result found for Subscriber" } };
        return {
          contact,
          contactLists: state.contactLists,
          fieldValues: state.fieldValues,
          deals: [],
        };
      },
    },
    { path: /^\/contacts\/\d+\/contactTags$/, reply: () => ({ contactTags: state.contactTags }) },
    { path: /^\/contacts\/\d+\/deals$/, reply: () => ({ deals: state.deals }) },
    { path: "/lists", reply: () => ({ lists: LISTS, meta: { total: String(LISTS.length) } }) },
    { path: "/fields", reply: () => ({ fields: FIELDS, meta: { total: String(FIELDS.length) } }) },
    {
      path: "/tags",
      reply: ({ query }) => {
        const search = (query.get("search") || "").toLowerCase();
        const ids = (query.get("ids") || "").split(",").filter(Boolean);
        const tags = TAGS.filter(
          (t) => (!search || t.tag.includes(search)) && (!ids.length || ids.includes(t.id)),
        );
        return { tags, meta: { total: String(tags.length) } };
      },
    },
    {
      path: "/dealGroups",
      reply: () => ({ dealGroups: state.pipelines, dealStages: STAGES, meta: { total: "1" } }),
    },
    { path: "/users/me", reply: () => ({ user: { id: "3", username: "api" } }) },
  ];
}

module.exports = { ANA, LISTS, FIELDS, TAGS, PIPELINES, STAGES, DEALS, account, accountRoutes };
