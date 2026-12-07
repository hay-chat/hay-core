# Brevo plugin (`hay-plugin-brevo`)

Connects a [Brevo](https://www.brevo.com) (formerly Sendinblue) account to the Hay agent so it can
look up the customer's contact, update their attributes, add them to or remove them from lists,
unsubscribe them from all marketing email, open CRM deals, leave notes and record custom events.

- **Archetype:** A, a local bundled MCP server (`mcp/`) spawned over stdio.
- **Auth:** API v3 key in the `api-key` header
  ([docs](https://developers.brevo.com/docs/api-key-authentication)). Keys start with `xkeysib-`
  and have full access to the account; Brevo has no per-key scopes.
- **API base:** `https://api.brevo.com/v3`.
- **Rate limits** ([docs](https://developers.brevo.com/docs/api-limits)): contacts and events 10
  req/s (36,000/h) on the general tier. CRM endpoints are not listed separately and may fall under
  "all other endpoints" (100 req/h on the general tier), so pipelines are cached for 5 minutes and
  the contact lookup does not read deals. On 429 the client waits out
  `x-sib-ratelimit-reset` (or `Retry-After`) of up to 5 s for any method
  ([headers](https://developers.brevo.com/docs/limit-headers)), retries 5xx/network errors on GET
  only, and never replays a write (a failed write is `OUTCOME_UNKNOWN`).

## Why not Brevo's hosted MCP server

Brevo hosts an MCP server (`https://mcp.brevo.com/v1/brevo/mcp`, plus per-module servers such as
`brevo_contacts`, `brevo_deals`, `brevo_notes`; [docs](https://developers.brevo.com/docs/mcp-protocol)).
Its key "grants full read and write access to your account", there are no scopes, and there is
no events module. Wrapped as archetype B, the agent could read or change any contact, lift an email
blocklist, or merge (delete) contacts, and nothing could tie a call to the customer Hay verified.
This plugin's own server enforces the identity gate and the opt-out rules below in code.

## Configuration

| Field    | Required | Notes                                                               |
| -------- | -------- | ------------------------------------------------------------------- |
| `apiKey` | yes      | Settings → SMTP & API → API keys (`xkeysib-…`). Encrypted. Checked with `GET /v3/account`. |

Network egress: `api.brevo.com` only.

## Tools: playbook steps, not endpoints

| Tool                     | Risk               | Playbook step                                      | API calls                                                                  |
| ------------------------ | ------------------ | -------------------------------------------------- | -------------------------------------------------------------------------- |
| `brevo_get_contact`      | read, customerData | "Am I subscribed? What do you have on me?"         | `GET /contacts/{email}?identifierType=email_id`, `GET /contacts/lists`     |
| `brevo_update_contact`   | customer_update    | Fix name/phone/attributes (creates if new)         | `GET /contacts/attributes`, `PUT /contacts/{email}` or `POST /contacts`    |
| `brevo_add_to_list`      | customer_update    | "Sign me up for the newsletter"                    | `POST /contacts/lists/{id}/contacts/add` or `POST /contacts` with `listIds` |
| `brevo_remove_from_list` | customer_update    | "I don't want the product updates"                 | `POST /contacts/lists/{id}/contacts/remove`                                |
| `brevo_unsubscribe`      | customer_update    | "Stop emailing me" (all marketing email)           | `PUT /contacts/{email}` `{ emailBlacklisted: true }`                       |
| `brevo_create_deal`      | other_write        | Open a deal for a quote/demo (finds first)         | `GET /crm/pipeline/details/all`, `GET /crm/deals`, `POST /crm/deals`, `POST /crm/notes` |
| `brevo_add_note`         | note               | Leave context for the team (contact or deal)       | `POST /crm/notes`                                                          |
| `brevo_track_event`      | other_write        | Record a custom event for automations              | `POST /events` (`identifiers.contact_id`)                                  |

Rules the tools enforce (not the prompt):

- **Opt-outs only go one way.** `brevo_unsubscribe` only ever sends `emailBlacklisted: true`; no
  tool sends `false`, `forceMerge` (merging deletes a contact) or an `EMAIL` change (Brevo lifts
  the blocklist when a blocklisted contact's email changes). `brevo_add_to_list` refuses a
  blocklisted contact before any write and points them to the merchant's signup form.
- Lists, attributes, pipelines and stages are matched by name (case/accents ignored); ambiguous
  names return the candidates, unknown ones the available names.
- Attribute values are checked against the attribute's type (date `YYYY-MM-DD`, number, yes/no,
  category label → its numeric value, multiple-choice options, phone with country code), because
  Brevo silently ignores a wrongly typed value. Calculated and global attributes are refused.
- `get_contact` returns attributes other than name and phone to staff only (the team's own data).
- `add_to_list` (an opt-in) runs only for the verified customer's own email, never for staff or
  an address the model typed: consent is the customer's own word. Leaving a list works for staff.
- `create_deal` for a customer ignores `stage` and `amount` (listed in `ignored`): the deal starts
  at the first stage with no amount; staff set those.
- `create_deal` returns the customer's deal with the same name instead of creating a duplicate;
  the only pipeline and its first stage are the defaults. If the optional note fails after the
  deal was created, the result says so and tells the agent not to create the deal again.
- `add_note` only attaches to the customer's own (linked) deals. Note text is HTML-escaped.
- `track_event` normalises the event name to Brevo's allowed characters, needs an existing
  contact and never creates one.
- Already done / not a contact is a success, not an error, for add, remove and unsubscribe.

### Risk classes and approval

The consent tools are `customer_update`: a change on the customer's own record that runs by
default, so an opt-out is honoured at once; it is deliberately not `destructive` (always held).
The blocklist cannot be lifted through Hay, but the merchant can lift it in Brevo, so it is not
irreversible for the business. Deals and events are `other_write` (they can start automations; no
money moves); notes are `note`.

## Verified customer only

Every tool acts only for the customer whose email core verified for the conversation
(`_meta["chat.hay/customer"]`, see `mcp/lib/identity.js` and `@hay/plugin-sdk/identity`):
`verified` uses that email and refuses any other; `staff` (playground) uses the email given;
anyone else is refused before any Brevo call and told to use the unsubscribe link in any email.
`get_contact` is also declared `customerData`.

## Dependencies

`mcp/` uses `@modelcontextprotocol/sdk` and `zod` (as the other bundled servers) and native
`fetch`. Install them with `npm install --ignore-scripts` inside `mcp/` (see
`.claude/skills/build-plugin/reference/anti-patterns.md` → "The mcp/ dependency gap").

## Tests

`npm run test --workspace=plugins/core/brevo` runs `mcp/tests/*` (fetch stubs, per tool: happy
path, identity refusals, not found, auth/scope errors, rate limit, no write replay) and
`test/check-api-key.test.ts`.

## Unverified / assumptions

- CRM rate limits: Brevo's limits page does not list `/crm/*` separately.
- `amount` as a deal attribute key comes from the `GET /crm/deals` example, not the create-deal
  schema (which documents only `pipeline`, `deal_stage`, `deal_owner`).
- The add/remove-list response nests `success`/`failure` inconsistently in Brevo's examples; both
  shapes are read.
- Whether `GET /contacts/{email}` returns category attribute values as the
  label or the number is not documented; `get_contact` shows what Brevo returns.
