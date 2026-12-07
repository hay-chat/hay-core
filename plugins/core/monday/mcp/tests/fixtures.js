/** A fake monday.com account: a writable support board with customers' items and a read-only roadmap. */

const STATUS_LABELS = [
  { id: 0, label: "Working on it", color: "#fdab3d", index: 0 },
  { id: 1, label: "Done", color: "#00c875", index: 1, is_done: true },
  { id: 5, label: "Waiting for customer", color: "#c4c4c4", index: 2 },
  { id: 2, label: "Stuck", color: "#e2445c", index: 3 },
];

const SUPPORT = {
  id: "1001",
  name: "Support requests",
  state: "active",
  workspace: { name: "Customer Success" },
  groups: [
    { id: "topics", title: "New requests" },
    { id: "group_done", title: "Done" },
  ],
  columns: [
    { id: "name", title: "Name", type: "name", settings: {} },
    { id: "status", title: "Status", type: "status", settings: { labels: STATUS_LABELS } },
    { id: "email", title: "Email", type: "email", settings: {} },
    { id: "text_order", title: "Order number", type: "text", settings: {} },
    { id: "long_text", title: "Description", type: "long_text", settings: {} },
    { id: "phone", title: "Phone", type: "phone", settings: {} },
    { id: "date4", title: "Due date", type: "date", settings: {} },
    {
      id: "priority",
      title: "Priority",
      type: "status",
      settings: { labels: [{ id: 3, label: "High" }, { id: 4, label: "Low" }] },
    },
    {
      id: "dropdown",
      title: "Category",
      type: "dropdown",
      settings: { labels: [{ id: 1, label: "Billing" }, { id: 2, label: "Shipping" }, { id: 3, label: "Old", is_deactivated: true }] },
    },
    { id: "text_internal", title: "Internal notes", type: "text", settings: {} },
    { id: "formula", title: "Score", type: "formula", settings: {} },
  ],
};

const ROADMAP = {
  id: "2002",
  name: "Product roadmap",
  state: "active",
  workspace: { name: "Product" },
  groups: [{ id: "topics", title: "This quarter" }],
  columns: [
    { id: "name", title: "Name", type: "name", settings: {} },
    { id: "status", title: "Stage", type: "status", settings: JSON.stringify({ labels: [{ id: 0, label: "Planned" }, { id: 1, label: "Shipped" }] }) },
    { id: "text", title: "Feature area", type: "text", settings: {} },
  ],
};

const cv = (id, type, text, value = null) => ({ id, type, text, value });

function supportItem(id, name, email, status, order) {
  return {
    id,
    name,
    state: "active",
    url: `https://acme.monday.com/boards/1001/pulses/${id}`,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-05T10:00:00Z",
    board: { id: "1001", name: "Support requests" },
    group: { id: "topics", title: "New requests" },
    column_values: [
      cv("name", "name", name),
      cv("status", "status", status, status ? JSON.stringify({ index: 5 }) : null),
      cv("email", "email", email, JSON.stringify({ email, text: email })),
      cv("text_order", "text", order, JSON.stringify(order)),
      cv("text_internal", "text", "refund risk", JSON.stringify("refund risk")),
      cv("phone", "phone", "", null),
    ],
    updates: [
      { id: "9001", text_body: "We sent a replacement.", created_at: "2026-12-05T10:00:00Z", creator: { name: "Maria" } },
      { id: "9000", text_body: "Customer reported damage.", created_at: "2026-12-01T10:00:00Z", creator: { name: "Hay" } },
    ],
  };
}

const ITEM_ANA = supportItem("501", "Damaged mug", "ana@example.com", "Waiting for customer", "1042");
const ITEM_BOB = supportItem("502", "Late parcel", "bob@example.com", "Working on it", "1043");

const ROADMAP_ITEM = {
  id: "601",
  name: "Dark mode",
  state: "active",
  url: "https://acme.monday.com/boards/2002/pulses/601",
  created_at: "2026-11-01T10:00:00Z",
  updated_at: "2026-11-02T10:00:00Z",
  board: { id: "2002", name: "Product roadmap" },
  group: { id: "topics", title: "This quarter" },
  column_values: [cv("status", "status", "Planned"), cv("text", "text", "Web app")],
  updates: [],
};

function setEnv() {
  process.env.MONDAY_API_TOKEN = "tok_test";
  delete process.env.MONDAY_ACCESS_TOKEN;
  process.env.MONDAY_API_VERSION = "2026-10";
  process.env.MONDAY_READ_BOARDS = "Product roadmap";
  process.env.MONDAY_WRITE_BOARDS = "https://acme.monday.com/boards/1001/views/5";
  process.env.MONDAY_HIDDEN_COLUMNS = "internal notes";
  process.env.MONDAY_CUSTOMER_EMAIL_COLUMN = "Email";
}

/**
 * GraphQL operations of a fake account. `found` is what a FindItems call
 * returns (the stub does not filter; tests assert the variables), `items`
 * what GetItem can read. Writes are recorded in `created`, `updates`, `changed`.
 */
function mondayOps({ found = [], cursor = null, items = [ITEM_ANA, ITEM_BOB, ROADMAP_ITEM], created = [], updates = [], changed = [] } = {}) {
  return {
    BoardNames: () => ({
      boards: [
        { id: "2002", name: "Product roadmap" },
        { id: "1001", name: "Support requests" },
      ],
    }),
    BoardsById: ({ ids }) => ({ boards: [SUPPORT, ROADMAP].filter((b) => ids.includes(b.id)) }),
    FindItems: () => ({ items_page_by_column_values: { cursor, items: found } }),
    GetItem: ({ ids }) => ({ items: items.filter((it) => ids.includes(it.id)) }),
    CreateItem: (vars) => {
      created.push(vars);
      const values = vars.columnValues ? JSON.parse(vars.columnValues) : {};
      return {
        create_item: {
          id: "777",
          name: vars.itemName,
          state: "active",
          url: "https://acme.monday.com/boards/1001/pulses/777",
          board: { id: vars.boardId, name: "Support requests" },
          group: vars.groupId === "group_done" ? { id: "group_done", title: "Done" } : { id: "topics", title: "New requests" },
          column_values: Object.entries(values).map(([id, v]) => cv(id, "text", typeof v === "string" ? v : v && (v.email || v.text || v.date || ""))),
        },
      };
    },
    AddUpdate: (vars) => {
      updates.push(vars);
      return { create_update: { id: "9100", created_at: "2026-12-07T10:00:00Z" } };
    },
    ChangeValues: (vars) => {
      changed.push(vars);
      const item = items.find((it) => it.id === vars.itemId);
      const values = JSON.parse(vars.columnValues);
      const labels = SUPPORT.columns.find((c) => c.id === "status").settings.labels;
      return {
        change_multiple_column_values: {
          ...item,
          column_values: item.column_values.map((c) =>
            c.id in values ? { ...c, text: labels.find((l) => l.id === values[c.id].index).label } : c,
          ),
        },
      };
    },
  };
}

module.exports = { SUPPORT, ROADMAP, ITEM_ANA, ITEM_BOB, ROADMAP_ITEM, setEnv, mondayOps };
