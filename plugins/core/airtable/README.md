# Airtable plugin (`hay-plugin-airtable`)

Lets the Hay agent look up rows (an order by number, a booking by reference, a customer by
email), add rows and update fields in [Airtable](https://airtable.com), only in the tables the
business lists. Writes only reach tables explicitly marked writable.

- **Archetype:** A, local bundled MCP server (`mcp/`) spawned over stdio.
- **Auth:** Airtable personal access token (`Authorization: Bearer pat…`).
- **API:** `https://api.airtable.com` ([Web API docs](https://airtable.com/developers/web/api/introduction)).
- **Token scopes:** `schema.bases:read`, `data.records:read`, plus `data.records:write` for writes.

## Configuration

| Field             | Required | Notes                                                                                     |
| ----------------- | -------- | ----------------------------------------------------------------------------------------- |
| `apiToken`        | yes      | Personal access token. Stored encrypted.                                                  |
| `tables`          | yes      | Readable tables, one per line / `;`: `Base / Table`, `appX/tblY`, a table URL, or a name. |
| `writableTables`  | no       | Tables the agent may add rows to and update (readable too). Empty = read-only.            |
| `ownerEmailField` | no       | Field holding the customer's email. Tables with it are customer data (see below).         |
| `customerFields`  | no       | Fields a customer (not staff) may change on an existing row. Empty = customers change nothing. |
| `hiddenFields`    | no       | Field names never read, searched or written (comma-separated, all tables).                |

`onValidateAuth` calls `GET /v0/meta/whoami`, lists bases, and checks every configured table
resolves to exactly one table, so a typo is reported when the settings are saved. A writable table
without the `ownerEmailField` field is logged as a warning (the SDK has no non-blocking warning for
the settings form) and listed to staff by `airtable_list_tables` as `settingsWarnings`.

## Tools

| Tool                     | Risk        | Playbook step                                    | Airtable calls                                       |
| ------------------------ | ----------- | ------------------------------------------------ | ---------------------------------------------------- |
| `airtable_list_tables`   | read        | "What can I look up?" (and, for staff, setup)    | `GET /v0/meta/bases`, `GET /v0/meta/bases/{id}/tables` |
| `airtable_find_records`  | read        | Look up an order / booking / customer by a value | `GET /v0/{base}/{table}?filterByFormula=…` or `…/{rec}` |
| `airtable_create_record` | other_write | Add a booking request / lead / return            | `POST /v0/{base}/{table}` (`typecast: false`)        |
| `airtable_update_record` | other_write | Change a status, date or contact detail          | find the row, then `PATCH …/{rec}`                   |

Rules enforced in the tools, not the prompt:

- Only configured tables resolve; writes refuse tables not in `writableTables` before any request.
- Fields are matched by name leniently; unknown, hidden and computed fields (formula, rollup,
  lookup, count, autoNumber, created/modified, button, aiText) are refused before writing.
  Values are normalised per field type (numbers, yes/no, select options, dates) and sent with
  `typecast: false`, so a write never creates select options or linked rows.
- Update identifies exactly one row (by `record_id` or an exact `find_field`/`find_value` match;
  several matches return the candidates) and returns the old and new values.
- A create/update that fails with a network error or 5xx is never replayed (`OUTCOME_UNKNOWN`).
- 429: Airtable blocks the base for 30 s, so it is returned as `RATE_LIMITED` instead of retried.
  Requests to one base are spaced 220 ms apart to stay under 5 req/s.

### Formula injection

`find_records` builds `filterByFormula` from customer text. `mcp/lib/formula.js` keeps it inert:
the value only ever appears inside one double-quoted literal with `\` and `"` backslash-escaped
and control characters folded to spaces, and fields are referenced by schema id (`{fldXXXX}`,
alphanumeric only), never by a name the model typed. `mcp/tests/formula.test.js` parses the
generated formulas and checks that injection payloads stay in the literal.

### Customer rows

With `ownerEmailField` set, a table that has that field holds customer rows: staff (playground)
see every row; a customer core verified by email (`_meta["chat.hay/customer"]`, see
`@hay/plugin-sdk/identity`) only rows whose owner field equals their email (narrowed in the
formula, then re-checked in code); anyone else is refused. Create fills the verified customer's
email in, and refuses an owner email from anyone but staff or that customer; update cannot move a
row to another email.

Updates by anyone but staff are limited to `customerFields` (on every table, owned or not), so a
customer cannot set Status, Paid or a price on their own row; with none configured, customer updates
are refused. `airtable_list_tables` shows each writable table's `customerMayChange`. Tables without the field are treated as
shared reference data. No tool is declared `customerData`, because most enabled tables are not
customer data; the check lives in `mcp/lib/access.js`.

## Build & test

```bash
# from the repo root
npm run build --workspace=plugins/core/airtable   # tsc -> dist/index.js
npm test --workspace=plugins/core/airtable        # vitest: mcp/tests
```

`mcp/` is plain CommonJS outside the TS build. Its dependencies (`@modelcontextprotocol/sdk`,
`zod`) are installed with `npm install` in `mcp/` (the plugin manager does this when
`mcp/node_modules` is missing); `mcp/package-lock.json` is committed, `mcp/node_modules` is
gitignored.

## Not verified against a live account

Endpoints, scopes, error bodies and rate limits come from the docs linked in the code. Not tried
against a real base:

- Field references by id (`{fldXXXX}`) inside `filterByFormula` (the list-records docs say
  formulas "can reference field names or IDs").
- Backslash escaping of `"` and `\` inside formula strings (Airtable's documented string syntax;
  a community report says escaped quotes may not match on linked-record fields).

## Follow-ups

- **OAuth2** as an alternative to a personal access token: `register.auth.oauth2` with
  `https://airtable.com/oauth2/v1/authorize` / `https://airtable.com/oauth2/v1/token`, scopes
  `schema.bases:read data.records:read data.records:write`, PKCE S256 (core already sends it,
  `server/services/oauth.service.ts`), env `AIRTABLE_CLIENT_ID` / `AIRTABLE_CLIENT_SECRET` from an
  integration registered at airtable.com/create/oauth. Access tokens last 60 min and refresh
  tokens rotate on every refresh, so core's refresh must store the new refresh token each time.
  See https://airtable.com/developers/web/api/oauth-reference.
- **Knowledge import** of a chosen table as documents (archetype D, like `notion`): a separate
  `trpcRouter` path, left out to keep this plugin small.
- A table picker UI fed by `airtable_list_tables`' staff output, instead of typed table names.
