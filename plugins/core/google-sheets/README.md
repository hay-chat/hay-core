# Google Sheets plugin

Lets the agent use a Google Sheets spreadsheet as a small support database: look up rows (an order
by number, a booking by reference, a price or stock level), log requests (a lead, a return, a
callback) as new rows, and change the columns the business allows on the verified customer's own
row. It talks to the Sheets API v4 (`https://sheets.googleapis.com/v4/spreadsheets`) through the
bundled MCP server in `mcp/`.

Docs used:
<https://developers.google.com/workspace/sheets/api/reference/rest> (spreadsheets.create / get,
values.get / batchGet / append / batchUpdate),
<https://developers.google.com/workspace/sheets/api/reference/rest/v4/ValueInputOption>,
<https://developers.google.com/workspace/sheets/api/guides/concepts> (A1 notation),
<https://developers.google.com/workspace/sheets/api/limits>,
<https://developers.google.com/workspace/sheets/api/scopes>,
<https://developers.google.com/workspace/drive/api/guides/api-specific-auth>,
<https://developers.google.com/workspace/drive/api/guides/properties> and
<https://developers.google.com/workspace/drive/api/guides/search-files> (appProperties),
<https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update>,
<https://developers.google.com/identity/protocols/oauth2/web-server> (OAuth).

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `google_sheets_list_sheets` | read | Enabled tabs, their columns, what may be added/changed, which tabs hold customers' rows. Staff also get the link, tabs not enabled and settings problems |
| `google_sheets_find_rows` | read | Rows where a column matches (exact or contains), or one row by number. Customers' tabs: only the verified customer's rows (all of them when no value is given) |
| `google_sheets_append_row` | write (`other_write`) | New row in an append tab; Date column filled in; email column forced to the verified email |
| `google_sheets_update_row` | write (`other_write`) | Listed writable columns on one row: staff any row, a verified customer only their own row on a customers' tab |

Not `customerData`: many tabs are shared reference data. Ownership is enforced in the tools
(`mcp/lib/access.js`), for reads and writes.

## How it connects, and the scope choice

Google OAuth 2.0, authorization code with offline access, through Hay.chat's Google app (the one
Google Calendar uses): core reads `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`, runs the
consent screen with `access_type=offline&prompt=consent&include_granted_scopes=true` and refreshes
the 1-hour access tokens. `startLocalStdio` gets `env` as a function, read before every call, so
the MCP server restarts with the fresh token (same as Olist ERP).

The only scope is **`drive.file`**, which Google classifies as non-sensitive and recommends: the app
reaches only files it created or that the user picked with the Google Picker.

| Option | Classification | What Google requires | Why (not) |
| --- | --- | --- | --- |
| `drive.file` + Google Picker | non-sensitive | brand verification only | The Picker is client-side JavaScript loaded from `apis.google.com` that renders Google frames. The dashboard's Content-Security-Policy (`dashboard/server/utils/security-headers.ts`) allows neither, and plugin settings cannot change it. Not feasible today. |
| **`drive.file` + the plugin creates the spreadsheet** (chosen) | non-sensitive | brand verification only | Works with no UI. The merchant copies the tabs the agent may use into it (right-click a tab → Copy to → Existing spreadsheet). Hay.chat can see no other file in their Drive. |
| `spreadsheets` | sensitive ("See, edit, create, and delete all your Google Sheets spreadsheets") | sensitive-scope verification (justification, demo video) on top of brand verification; no security assessment (that is for restricted scopes) | Works with any existing sheet, but grants access to every spreadsheet the merchant has, far more than the agent needs. |

So: Hay.chat creates "Hay.chat customer service" (a "Requests" tab with Date, Email, Name, Phone,
Request, Details) on the first connection test or worker start, marks it with a private Drive
`appProperties` entry and finds it again by that marker (the oldest if there are several). The
optional advanced `spreadsheet` setting picks one of Hay.chat's spreadsheets by link; a spreadsheet
the merchant created themselves gives a 404 under `drive.file`, and the connection test says so.

If the Picker becomes possible (CSP allowing `https://apis.google.com` in `script-src` and
`https://docs.google.com` in `frame-src`, plus a plugin UI component and a Picker API key), it can
be added without changing the scope.

## Rules enforced in code

- Only listed tabs are visible; hidden columns are never read, searched or written. The email
  column is detected from the raw header, so hiding it still limits rows to their owner.
- Customers' tabs (those with the customer email column): reads return only the verified
  customer's rows; an unverified caller gets PRECONDITION; "another customer's row" and "no such
  row" give the same NOT_FOUND.
- Appends: verified customer → email column is their verified email (another one is refused);
  unverified caller → the typed email is written followed by "(identity not verified)", so the row
  is never matched as a verified customer's.
- Append cap per MCP process (`mcp/lib/append-limit.js`): in any 10 minutes, a verified customer may
  add 10 rows (per email) and all unverified callers together 30; staff are not capped. Past that the
  tool refuses with PRECONDITION (`details.reason: APPEND_LIMIT`, not retryable) and tells the agent
  to hand off, so a chat cannot flood the sheet or use up the Google app's shared write quota.
- Updates: only the columns listed for that tab in "Columns the assistant may change", never the
  email column; staff any row, a verified customer only their own row on a customers' tab, nobody
  else. Old and new values are returned.
- Formula injection: writes use `valueInputOption=USER_ENTERED` (numbers and dates stay typed),
  and every text starting with `=`, `+`, `-`, `@`, an apostrophe or a tab/newline (also after
  leading spaces) gets a leading apostrophe, which makes Sheets store it as plain text.
- A 429 is not retried (the quota is 60 reads and 60 writes per minute per user); reads are retried
  on 5xx/network errors, writes never (OUTCOME_UNKNOWN).
- Tabs are read up to 5,000 data rows.

## Why not Google's hosted Sheets MCP server

Google offers a Sheets MCP server with its own quotas. Its tools are generic spreadsheet
operations, so the tab allow-list, hidden columns, per-customer row filtering, writable-column list
and formula-safe writes could not be enforced in code. See the Google Calendar plugin README for
Google's policy on agents calling REST directly; only `mcp/lib/client.js` talks to the Sheets API.

## MCP dependencies

`mcp/node_modules` is not committed: run `npm install --ignore-scripts` in `mcp/` (as for the other
bundled MCP servers) or package with `hay plugin pack`.

## Tests

`npm run test --workspace=plugins/core/google-sheets`: tool flows against a fetch stub
(`mcp/tests`), every tool classified (`tool-risk.test.js`), and the connection helpers
(`src/connection.test.ts`).
