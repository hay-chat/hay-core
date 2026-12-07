# monday.com plugin

Connects a [monday.com](https://monday.com) account to Hay so the support agent can find items on
the boards the business allows (a support request by ticket or order number, a lead by email),
read an item with its latest updates, and, on boards the business lets it change, create an item
(support request, lead, bug report), add an update (comment) and change a status.

Archetype A: a local MCP server in `mcp/` over the monday.com GraphQL API
(`https://api.monday.com/v2`). Every document is a constant; ids, names and customer input travel
only as GraphQL variables (tests assert this, including an injection attempt).

## Why not monday.com's hosted MCP server

monday.com hosts an MCP server (`https://mcp.monday.com/mcp`, OAuth with monday as identity
provider; a custom OAuth app's token works there). It is not used because:

- it exposes 60+ tools (boards, docs, dashboards, automations, deletes) whose list monday changes
  without notice (marked beta), so they cannot be risk-classified up front;
- it cannot be limited to the boards the business picked (only to the user's permissions and the
  app's scopes);
- it cannot limit items to the verified customer in the conversation.

## How it connects

**Connection mode**:

- **Connect with monday.com** (OAuth 2.1, default when the server has the app): core runs the flow
  (`https://auth.monday.com/oauth2/authorize`, token endpoint
  `https://auth.monday.com/oauth_ms/oauth/token`, PKCE S256 which monday requires, client secret in
  the body). Access tokens expire (`expires_in`) and refresh tokens rotate on every use; core stores
  the new one. Sent as `Authorization: Bearer <token>`.
- **API token**: the merchant's personal API token (profile picture → Developers → API token),
  sent as `Authorization: <token>` with no prefix. The agent acts as that user.

Every call sends `API-Version` (setting **API version**, advanced, default `2026-10`, the current
version on 7 Dec 2026). monday will refuse calls without the header once it drops the default.

On save Hay runs `me` and checks every listed board is visible to the connected user.

### Server setup for OAuth

Create an app in the monday.com Developer Center with the **new OAuth flow (2.1)**, add the redirect
URL `${API_URL}/oauth/callback`, and give it these scopes (requested in the authorize URL too):

| Scope           | Used for                                   |
| --------------- | ------------------------------------------ |
| `me:read`       | connection check                           |
| `boards:read`   | boards, groups, columns, items             |
| `boards:write`  | create items, change column values         |
| `updates:read`  | an item's latest updates                   |
| `updates:write` | add an update to an item                   |

Then set `MONDAY_CLIENT_ID` and `MONDAY_CLIENT_SECRET` (unset = API-token mode only). Listing the
app in the monday marketplace needs monday's app review; an unlisted app can be installed with its
install link.

## Settings

| Field                 | Meaning                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------- |
| `readBoards`          | Boards the agent may read: board links, ids or exact names, one per line                     |
| `writeBoards`         | Boards it may also create items, add updates and change statuses on (readable too)          |
| `customerEmailColumn` | Column title holding the customer's email; boards with it are customer data (below)          |
| `hiddenColumns`       | Column titles never read, searched or written                                                |
| `apiVersion`          | `API-Version` header (advanced)                                                              |

## Tools

| Tool                   | Risk          | What it does                                                                                     |
| ---------------------- | ------------- | ------------------------------------------------------------------------------------------------ |
| `monday_list_boards`   | read          | Allowed boards with access, groups, visible columns and status/dropdown labels                   |
| `monday_find_items`    | read          | `items_page_by_column_values` on one column (default the item name), up to 20 items              |
| `monday_get_item`      | read          | One item (by id, link, or a unique column match) with its columns and latest updates            |
| `monday_create_item`   | `other_write` | Item in a group with column values by title (text, long text, numbers, status, dropdown, date, email, phone, link, checkbox) |
| `monday_add_update`    | `note`        | Update (comment) on an item; plain text, HTML-escaped, line breaks kept                         |
| `monday_change_status` | `other_write` | Staff only: status column (named, the only one, or the one called "Status") to an existing label; returns before/after |

Status and dropdown values must be existing labels (lenient match); labels are never created.
Status labels are set by their stable `id` from the column settings, as monday's docs require.

### Customer data

With `customerEmailColumn` set, boards that have that column hold customers' items. A verified
customer (`_meta["chat.hay/customer"]`, `@hay/plugin-sdk/identity`) only finds, reads or changes
items whose email column holds their email (the search adds that column as a second filter and the
code checks every result); an unverified customer gets `PRECONDITION`; staff (playground) see all.
New items on those boards get the verified customer's email. An email anyone else puts in that
column (an unverified caller, or one verified by phone only) is not written there, since the item
would then belong to that customer; it goes into an update labelled `[Unverified chat input …]` on
the new item instead (staff may fill the column). Items an unverified caller creates are named
`[Unverified] …`. Boards without the column are shared reference data any caller can read; an
update a non-staff caller adds to one of their items is labelled `[Unverified chat input …]`.
Changing a status is staff only: the state of a request or lead is the team's call. Items on
boards that are not enabled are refused without revealing their content.

## Rate limits and errors

monday answers application errors with HTTP 200 and `errors[].extensions.code`. The client maps
them to `@hay/plugin-sdk/tool-errors` codes. Rate limits (complexity budget, minute, concurrency,
IP) carry `extensions.retry_in_seconds` (or `Retry-After`, or "reset in N seconds" in the older
body): a wait up to 10 s is slept once and the call retried (a rate-limited call never ran, so this
is safe for mutations too); a longer wait becomes `RATE_LIMITED` with `retryInSeconds`. The daily
call limit is not retried. Network errors and 5xx are retried for queries only; a mutation becomes
`OUTCOME_UNKNOWN`.

## Dependencies

`mcp/` needs `@modelcontextprotocol/sdk` and `zod` (`npm install --omit=dev` in `mcp/`, see the
build-plugin skill's "mcp/ dependency gap"). `@hay/plugin-sdk` resolves from the workspace.

## Tests

`npm test` (vitest): `mcp/tests/*` with a GraphQL `fetch` stub routed by operation name, and
`src/connection.test.ts`.

## Docs

- https://developer.monday.com/api-reference/docs/authentication
- https://developer.monday.com/api-reference/docs/api-versioning
- https://developer.monday.com/api-reference/docs/rate-limits
- https://developer.monday.com/api-reference/docs/errors
- https://developer.monday.com/api-reference/docs/migrating-to-version-2025-04 (error shape)
- https://developer.monday.com/api-reference/reference/items-page-by-column-values
- https://developer.monday.com/api-reference/reference/items
- https://developer.monday.com/api-reference/reference/updates
- https://developer.monday.com/api-reference/reference/columns
- https://developer.monday.com/api-reference/reference/status
- https://developer.monday.com/api-reference/reference/dropdown
- https://developer.monday.com/api-reference/reference/phone
- https://developer.monday.com/apps/docs/oauth-2-1
- https://developer.monday.com/api-reference/docs/control-mcp-access-with-oauth-app
