/** A fake Airtable account: one base "Shop" with Orders, Products and Bookings, one other base. */

const SHOP = "appShop000000001";
const CRM = "appCrm0000000001";

const ORDERS = {
  id: "tblOrders0000001",
  name: "Orders",
  primaryFieldId: "fldOrdNumber0001",
  fields: [
    { id: "fldOrdNumber0001", name: "Order number", type: "singleLineText" },
    { id: "fldOrdEmail00001", name: "Email", type: "email" },
    {
      id: "fldOrdStatus0001",
      name: "Status",
      type: "singleSelect",
      options: { choices: [{ name: "Pending" }, { name: "Shipped" }, { name: "Cancelled" }] },
    },
    { id: "fldOrdTotal00001", name: "Total", type: "currency" },
    { id: "fldOrdNotes00001", name: "Internal notes", type: "multilineText" },
    { id: "fldOrdItems00001", name: "Items", type: "count" },
  ],
  views: [],
};

const PRODUCTS = {
  id: "tblProducts00001",
  name: "Products",
  primaryFieldId: "fldPrdName000001",
  fields: [
    { id: "fldPrdName000001", name: "Name", type: "singleLineText" },
    { id: "fldPrdPrice00001", name: "Price", type: "currency" },
    { id: "fldPrdStock00001", name: "In stock", type: "checkbox" },
    { id: "fldPrdNotes00001", name: "Internal notes", type: "multilineText" },
  ],
  views: [],
};

const BOOKINGS = {
  id: "tblBookings00001",
  name: "Bookings",
  primaryFieldId: "fldBkName0000001",
  fields: [
    { id: "fldBkName0000001", name: "Name", type: "singleLineText" },
    { id: "fldBkEmail000001", name: "Email", type: "email" },
    { id: "fldBkGuests00001", name: "Guests", type: "number" },
    { id: "fldBkDate0000001", name: "Date", type: "date" },
    {
      id: "fldBkType0000001",
      name: "Type",
      type: "singleSelect",
      options: { choices: [{ name: "Table" }, { name: "Terrace" }] },
    },
    { id: "fldBkVip00000001", name: "VIP", type: "checkbox" },
    { id: "fldBkRef00000001", name: "Reference", type: "autoNumber" },
    { id: "fldBkGuest000001", name: "Assigned to", type: "singleCollaborator" },
  ],
  views: [],
};

const CONTACTS = { id: "tblContacts00001", name: "Contacts", primaryFieldId: "fldCName00000001", fields: [], views: [] };

const ORDER_ANA = {
  id: "recOrderAna00001",
  createdTime: "2026-11-01T10:00:00.000Z",
  fields: {
    "Order number": "1042",
    Email: "ana@example.com",
    Status: "Pending",
    Total: 38,
    "Internal notes": "VIP, owes us a call",
    Items: 2,
  },
};
const ORDER_BOB = {
  id: "recOrderBob00001",
  createdTime: "2026-11-02T10:00:00.000Z",
  fields: { "Order number": "1043", Email: "bob@example.com", Status: "Shipped", Total: 12 },
};

function setEnv() {
  process.env.AIRTABLE_API_TOKEN = "patTEST.secret";
  process.env.AIRTABLE_TABLES = "Shop / Orders; Shop/Products";
  process.env.AIRTABLE_WRITABLE_TABLES =
    "https://airtable.com/appShop000000001/tblBookings00001/viwAbc?blocks=hide\nShop > Orders";
  process.env.AIRTABLE_HIDDEN_FIELDS = "internal notes";
  process.env.AIRTABLE_OWNER_EMAIL_FIELD = "Email";
  process.env.AIRTABLE_CUSTOMER_FIELDS = "";
}

/**
 * Meta routes plus record routes for every table. `records[tableId]` is what a
 * list returns (the stub does not evaluate formulas; tests assert the formula).
 */
function airtableRoutes({ records = {}, created = [], patched = [] } = {}) {
  const all = (tableId) => records[tableId] || [];
  return [
    {
      path: "/v0/meta/bases",
      reply: () => ({
        bases: [
          { id: SHOP, name: "Shop", permissionLevel: "create" },
          { id: CRM, name: "CRM", permissionLevel: "read" },
        ],
      }),
    },
    { path: `/v0/meta/bases/${SHOP}/tables`, reply: () => ({ tables: [ORDERS, PRODUCTS, BOOKINGS] }) },
    { path: `/v0/meta/bases/${CRM}/tables`, reply: () => ({ tables: [CONTACTS] }) },
    {
      path: /^\/v0\/appShop000000001\/tbl[A-Za-z0-9]+\/rec[A-Za-z0-9]+$/,
      reply: ({ path }) => {
        const [, , , tableId, recId] = path.split("/");
        const rec = all(tableId).find((r) => r.id === recId);
        return rec || { status: 404, body: { error: "NOT_FOUND" } };
      },
    },
    {
      path: /^\/v0\/appShop000000001\/tbl[A-Za-z0-9]+$/,
      reply: ({ path, query }) => {
        const tableId = path.split("/")[3];
        const max = Number(query.get("maxRecords") || 100);
        return { records: all(tableId).slice(0, max) };
      },
    },
    {
      method: "POST",
      path: /^\/v0\/appShop000000001\/tbl[A-Za-z0-9]+$/,
      reply: ({ body }) => {
        const rec = { id: "recNew0000000001", createdTime: "2026-12-07T10:00:00.000Z", fields: body.fields };
        created.push(body);
        return rec;
      },
    },
    {
      method: "PATCH",
      path: /^\/v0\/appShop000000001\/tbl[A-Za-z0-9]+\/rec[A-Za-z0-9]+$/,
      reply: ({ path, body }) => {
        const [, , , tableId, recId] = path.split("/");
        const rec = all(tableId).find((r) => r.id === recId);
        patched.push({ recId, body });
        return { ...rec, fields: { ...rec.fields, ...body.fields } };
      },
    },
  ];
}

module.exports = { SHOP, ORDERS, PRODUCTS, BOOKINGS, ORDER_ANA, ORDER_BOB, setEnv, airtableRoutes };
