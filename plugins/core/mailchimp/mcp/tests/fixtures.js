/**
 * A small fake Mailchimp account: two audiences and their members, served by
 * the fetch stub in harness.js. Shapes follow the Marketing API v3 responses.
 */

const crypto = require("node:crypto");

const hash = (email) => crypto.createHash("md5").update(email.toLowerCase()).digest("hex");

const NEWSLETTER = {
  id: "L1",
  name: "Newsletter",
  stats: { member_count: 120 },
  double_optin: true,
  subscribe_url_short: "http://eepurl.com/news",
  subscribe_url_long: "https://example.us6.list-manage.com/subscribe?u=1&id=L1",
};

const CUSTOMERS = {
  id: "L2",
  name: "Customers",
  stats: { member_count: 40 },
  double_optin: false,
  subscribe_url_short: "http://eepurl.com/cust",
  subscribe_url_long: "https://example.us6.list-manage.com/subscribe?u=1&id=L2",
};

const MERGE_FIELDS = [
  { tag: "FNAME", name: "First Name", type: "text", required: false },
  { tag: "LNAME", name: "Last Name", type: "text", required: false },
  { tag: "PHONE", name: "Phone Number", type: "phone", required: false },
  { tag: "BIRTHDAY", name: "Birthday", type: "birthday", required: false },
];

function member(listId, email, status, extra = {}) {
  return {
    id: hash(email),
    email_address: email,
    list_id: listId,
    status,
    merge_fields: { FNAME: "Ana", LNAME: "Silva", PHONE: "", ADDRESS: "" },
    tags: [{ id: 1, name: "VIP" }],
    tags_count: 1,
    timestamp_opt: "2025-03-01T10:00:00+00:00",
    last_changed: "2026-01-02T10:00:00+00:00",
    _links: [{ rel: "self" }],
    ...extra,
  };
}

const ACTIVITY = [
  {
    activity_type: "open",
    created_at_timestamp: "2026-11-20T09:00:00+00:00",
    campaign_id: "c1",
    campaign_title: "Black Friday",
  },
  {
    activity_type: "sent",
    created_at_timestamp: "2026-11-20T08:00:00+00:00",
    campaign_id: "c1",
    campaign_title: "Black Friday",
  },
];

/**
 * Routes over a mutable `state`:
 *   state.lists     audiences (default Newsletter + Customers)
 *   state.members   { "<listId>:<hash>": member }
 *   state.puts / state.patches / state.tagPosts  bodies the writes received
 *   state.fail      { "<METHOD> <path regex source>": { status, body } } forced failures
 */
function mailchimpRoutes(state) {
  state.lists = state.lists || [NEWSLETTER, CUSTOMERS];
  state.members = state.members || {};
  state.puts = [];
  state.patches = [];
  state.tagPosts = [];
  const memberPath = /^\/lists\/([^/]+)\/members\/([0-9a-f]{32})$/;
  const failFor = (method) => state.fail?.[method];
  return [
    {
      method: "GET",
      path: "/lists",
      reply: () => ({ lists: state.lists, total_items: state.lists.length }),
    },
    {
      method: "GET",
      path: /^\/lists\/([^/]+)\/merge-fields$/,
      reply: () => ({ merge_fields: MERGE_FIELDS }),
    },
    {
      method: "GET",
      path: memberPath,
      reply: ({ match }) => {
        const m = state.members[`${match[1]}:${match[2]}`];
        return m
          ? m
          : {
              status: 404,
              body: {
                title: "Resource Not Found",
                status: 404,
                detail: "The requested resource could not be found.",
              },
            };
      },
    },
    {
      method: "PUT",
      path: memberPath,
      reply: ({ match, body }) => {
        if (failFor("PUT")) return failFor("PUT");
        state.puts.push({ listId: match[1], body });
        const status = body.status || body.status_if_new;
        return member(match[1], body.email_address, status);
      },
    },
    {
      method: "PATCH",
      path: memberPath,
      reply: ({ match, body }) => {
        if (failFor("PATCH")?.[match[1]]) return failFor("PATCH")[match[1]];
        state.patches.push({ listId: match[1], body });
        return { ...state.members[`${match[1]}:${match[2]}`], ...body };
      },
    },
    {
      method: "POST",
      path: /^\/lists\/([^/]+)\/members\/([0-9a-f]{32})\/tags$/,
      reply: ({ match, body }) => {
        state.tagPosts.push({ listId: match[1], body });
        return { status: 204, body: null };
      },
    },
    {
      method: "GET",
      path: /^\/lists\/([^/]+)\/members\/([0-9a-f]{32})\/activity-feed$/,
      reply: ({ query }) => {
        const filters = (query.get("activity_filters") || "").split(",").filter(Boolean);
        const activity = filters.length
          ? ACTIVITY.filter((a) => filters.includes(a.activity_type))
          : ACTIVITY;
        return { activity, email_id: "x", list_id: "L1" };
      },
    },
  ];
}

/** Put a member on an audience in `state`. */
function addMember(state, listId, email, status, extra) {
  state.members = state.members || {};
  state.members[`${listId}:${hash(email)}`] = member(listId, email, status, extra);
}

module.exports = { mailchimpRoutes, addMember, hash, NEWSLETTER, CUSTOMERS, MERGE_FIELDS };
