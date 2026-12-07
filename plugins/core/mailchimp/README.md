# Mailchimp plugin

Lets the agent run newsletter and email-preference conversations on a connected
[Mailchimp](https://mailchimp.com) account: is the customer subscribed, sign them up (double
opt-in when the audience uses it), update their fields, unsubscribe them, manage their tags and
see which emails they were sent.

It spawns a local Node MCP server (`mcp/index.js`) over the **Mailchimp Marketing API v3**
(`https://<dc>.api.mailchimp.com/3.0`).

## Tools

| Tool                             | Risk                 | What it does                                                                                                       |
| -------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `mailchimp_list_audiences`       | read                 | Audiences with size, `double_optin` and the hosted signup form link.                                               |
| `mailchimp_get_subscriber`       | read, customer data  | The verified customer's status, tags and merge fields on every audience (or the one given).                        |
| `mailchimp_subscribe_contact`    | `customer_update`    | New contact: `PUT` with `status_if_new` `pending` (double opt-in, or not the owner) or `subscribed`. Existing: `PATCH` merge fields. |
| `mailchimp_unsubscribe_contact`  | `destructive` (held) | `PATCH status: unsubscribed` on one audience or every audience the customer is subscribed/pending on.              |
| `mailchimp_update_tags`          | `customer_update`    | `POST …/tags` with `active` / `inactive`; removes by the contact's own spelling of the tag.                        |
| `mailchimp_get_contact_activity` | read, customer data  | `GET …/activity-feed` (sent, open, click, bounce, unsub…), newest first, 1–25 items.                               |

Rules enforced in the tools, not the prompt:

- **Never re-subscribe an opt-out.** An `unsubscribed` or `cleaned` contact, or Mailchimp's
  "Member In Compliance State" / "Forgotten Email Not Subscribed" refusal, returns
  `status: "SIGNUP_FORM"` with the audience's `subscribe_url_short` for the customer to opt in
  themselves. No write runs.
- **Double opt-in follows the audience, for the address's owner only.** `pending` when
  `double_optin` is on; an `archived` contact always gets `pending` (earlier consent unknown); and
  any address that is not the verified customer's own (staff, unverified visitors) gets `pending`
  too, so consent always comes from the address's owner, never from the model or staff.
- **Own contact only.** Reading, unsubscribing, tagging and activity act only for the customer
  Hay.chat verified (`_meta["chat.hay/customer"]`, `@hay/plugin-sdk/identity`); staff in the
  playground may give any email. Subscribing a new address works for anyone (like the signup
  form, as `pending`); an existing contact is changed only for staff or its verified owner. A
  caller who is neither gets one answer (`CONFIRMATION_REQUESTED`) whether or not the address is
  on the audience, so the tool is not an existence oracle.
- **Team data stays with the team.** Note activity (`note_text`) and the `vip` flag are returned
  to staff only.
- **Audience resolution.** Name (partial, accent/case-insensitive) or id; else `defaultAudience`;
  else the only audience; otherwise the candidates are returned and the agent asks.
- Unknown merge fields are refused with the audience's fields; required-field errors from
  Mailchimp are relayed.
- Writes are never replayed after a timeout or 5xx (`OUTCOME_UNKNOWN`); 429 is retried with
  `Retry-After`. Membership searches run at most 4 requests at a time (Mailchimp allows 10
  simultaneous connections per user).

## Configuration

| Field             | Notes                                                                     |
| ----------------- | ------------------------------------------------------------------------- |
| `authMode`        | `oauth` (default when the server sets `MAILCHIMP_CLIENT_ID`) or `apiKey`. |
| `clientId`        | Server only, from `MAILCHIMP_CLIENT_ID`.                                  |
| `clientSecret`    | Server only, encrypted, from `MAILCHIMP_CLIENT_SECRET`.                   |
| `apiKey`          | API key (`<key>-<dc>`), encrypted. Fallback mode.                         |
| `defaultAudience` | Optional audience name or id that writes default to.                      |

### Auth and the data center

- OAuth: `https://login.mailchimp.com/oauth2/authorize` → `https://login.mailchimp.com/oauth2/token`
  (form-encoded `authorization_code` grant, no scopes). Tokens never expire and there is no
  refresh token.
- The API host depends on the account's data center. `onConnected` reads it from
  `GET https://login.mailchimp.com/oauth2/metadata` (`Authorization: OAuth <token>`, field `dc`,
  fallback `api_endpoint`) and stores it as the credential `dc`; `onStart` re-reads it if missing.
  An API key carries it as its suffix (`…-us6`).
- The current docs show `https://api.mailchimp.com/3.0` as the root URL, but on 2026-12-07 that
  host answered `403 "The API key provided is linked to a different datacenter"` for a key from
  another data center, so the plugin keeps the data-center host.
- Both credentials are sent as `Authorization: Bearer <token>`.
- Egress: `*.api.mailchimp.com`, `login.mailchimp.com`.

## API references

- Authentication: https://mailchimp.com/developer/marketing/api-concepts/authentication/
- OAuth 2: https://mailchimp.com/developer/marketing/api-concepts/authentication/oauth-2/
- OAuth app setup: https://mailchimp.com/developer/marketing/build/start-developing/set-up-an-oauth-app/
- Lists: https://mailchimp.com/developer/marketing/api/lists/list/
- Members (get / upsert / update): https://mailchimp.com/developer/marketing/api/lists/members/
- Member tags: https://mailchimp.com/developer/marketing/api/lists/members/create-member-tag/
- Activity feed: https://mailchimp.com/developer/marketing/api/lists/members/list-member-activity-feed/
- Activity schemas: https://mailchimp.com/developer/marketing/api-concepts/alternative-schemas/
- Merge fields: https://mailchimp.com/developer/marketing/api/lists/merge-fields/list-merge-fields/
- Errors: https://mailchimp.com/developer/marketing/api-concepts/errors/
- Rate limits: https://mailchimp.com/developer/marketing/api-concepts/rate-limits-and-timeouts/

## The `mcp/` dependency install

`mcp/node_modules` is gitignored. `scripts/build-plugins.sh` installs it (`npm install
--ignore-scripts` in `mcp/`) when it is missing, and the worker refuses to spawn the server
without it (`packages/plugin-sdk/sdk/mcp-runtime.ts`). By hand:
`cd plugins/core/mailchimp/mcp && npm install --ignore-scripts`.

## Build and test

```bash
# from the repo root
npm run build --workspace=plugins/core/mailchimp
npm run test  --workspace=plugins/core/mailchimp
```
