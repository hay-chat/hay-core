/** A fake spreadsheet and Sheets API routes for the tool tests. */

const ID = "sheet123";
const ROOT = `/v4/spreadsheets/${ID}`;

const TABS = {
  Orders: [
    ["Order", "Email", "Status", "Phone", "Notes", "Cost"],
    ["1042", "ana@example.com", "Shipped", "+55 11 99999-0000", "", "10"],
    ["1043", "bob@example.com", "Pending", "", "", "12"],
    [],
    ["1044", "Ana@Example.com ", "Pending", "", "", "9"],
  ],
  Requests: [["Date", "Email", "Name", "Request", "Details"]],
  Prices: [
    ["Product", "Price"],
    ["Blue shirt", "49.90"],
    ["Red shirt", "59.90"],
  ],
  Internal: [["Secret"], ["x"]],
};

function setEnv(overrides = {}) {
  Object.assign(process.env, {
    GOOGLE_SHEETS_ACCESS_TOKEN: "ya29.test",
    GOOGLE_SHEETS_SPREADSHEET_ID: ID,
    GOOGLE_SHEETS_TABS: "Orders\nPrices",
    GOOGLE_SHEETS_APPEND_TABS: "Requests",
    GOOGLE_SHEETS_WRITABLE_COLUMNS: "Orders: Phone, Notes, Email\nPrices: Price",
    GOOGLE_SHEETS_OWNER_COLUMN: "Email",
    GOOGLE_SHEETS_HIDDEN_COLUMNS: "Cost",
    ...overrides,
  });
}

/** Tab title out of an A1 range like 'Orders'!1:5001. */
const tabOf = (range) => range.match(/^'((?:[^']|'')*)'/)[1].replace(/''/g, "'");

function sheetsRoutes({ tabs = TABS, append, batchUpdate } = {}) {
  return [
    {
      path: ROOT,
      reply: () => ({
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${ID}/edit`,
        properties: { title: "Hay.chat customer service", timeZone: "America/Sao_Paulo" },
        sheets: Object.keys(tabs).map((title, i) => ({ properties: { sheetId: i, title } })),
      }),
    },
    {
      path: `${ROOT}/values:batchGet`,
      reply: ({ query }) => ({
        valueRanges: query.getAll("ranges").map((range) => ({ range, values: [tabs[tabOf(range)][0]] })),
      }),
    },
    {
      path: new RegExp(`^${ROOT}/values/'`),
      reply: ({ path }) => {
        const range = path.slice(`${ROOT}/values/`.length);
        return { range, majorDimension: "ROWS", values: tabs[tabOf(range)] };
      },
    },
    {
      method: "POST",
      path: new RegExp(`^${ROOT}/values/.+:append$`),
      reply:
        append ||
        (({ body }) => ({
          spreadsheetId: ID,
          tableRange: "'Requests'!A1:E1",
          updates: { updatedRange: `'Requests'!A2:${"ABCDE"[body.values[0].length - 1]}2`, updatedRows: 1 },
        })),
    },
    {
      method: "POST",
      path: `${ROOT}/values:batchUpdate`,
      reply:
        batchUpdate ||
        (({ body }) => ({
          spreadsheetId: ID,
          responses: body.data.map((d) => ({
            updatedRange: d.range,
            updatedData: { range: d.range, values: [[String(d.values[0][0]).replace(/^'/, "")]] },
          })),
        })),
    },
  ];
}

module.exports = { ID, ROOT, TABS, setEnv, sheetsRoutes };
