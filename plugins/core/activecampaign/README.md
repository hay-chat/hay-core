# ActiveCampaign plugin (`hay-plugin-activecampaign`)

Connects an [ActiveCampaign](https://www.activecampaign.com) account to the Hay agent so it can
look up the customer's contact, update their details, manage tags and list subscriptions, leave
notes, record custom events and open or move deals.

- **Archetype:** A — local bundled MCP server (`mcp/`) spawned over stdio.
- **Auth:** API key in the `Api-Token` header
  ([docs](https://developers.activecampaign.com/reference/authentication)). The key belongs to an
  ActiveCampaign user and has that user's permissions.
- **API base:** the account's own host, `https://<account>.api-us1.com/api/3`.
- **Rate limit:** 5 requests/second per account; 429 carries `Retry-After`
  ([docs](https://developers.activecampaign.com/reference/rate-limits)). The client waits out a
  `Retry-After` of up to 5 s (any method), retries 5xx/network errors on GET only, and never
  replays a write (a failed write is `OUTCOME_UNKNOWN`).

## Configuration

| Field                    | Required | Notes                                                                                   |
| ------------------------ | -------- | --------------------------------------------------------------------------------------- |
| `apiUrl`                 | yes      | Settings → Developer → URL (`https://acme.api-us1.com`, `/api/3` optional) or `acme`.   |
| `apiKey`                 | yes      | Settings → Developer → Key. Encrypted.                                                  |
| `eventTrackingAccountId` | no       | `actid` from Settings → Tracking → Event Tracking API. With the key, adds `track_event`. |
| `eventTrackingKey`       | no       | Event key from Settings → Tracking. Encrypted.                                          |

Network egress: `{ fromConfig: "apiUrl", suffix: ".api-us1.com" }` and `trackcmp.net`. The API
key is only ever sent to an `*.api-us1.com` host (`apiOrigin()` in `src/index.ts` refuses
anything else, e.g. the `*.activehosted.com` login address); the event key only to
`trackcmp.net`.

## Tools: playbook steps, not endpoints

| Tool                               | Risk               | Playbook step                                 | API calls                                                                                    |
| ---------------------------------- | ------------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `activecampaign_get_contact`       | read, customerData | "Am I subscribed? What do you have on me?"    | `GET /contacts?email=`, `/contacts/{id}`, `/contactTags`, `/deals`, lists/fields/pipelines |
| `activecampaign_update_contact`    | customer_update    | Fix name/phone/custom fields (creates if new) | `GET /fields` (cached), `POST /contact/sync`                                                 |
| `activecampaign_add_tag`           | other_write        | Tag the contact                               | `GET /tags?search=`, `POST /contactTags` (idempotent)                                        |
| `activecampaign_remove_tag`        | other_write        | Untag the contact                             | `GET /contacts/{id}/contactTags`, `DELETE /contactTags/{id}`                                 |
| `activecampaign_subscribe_to_list` | customer_update    | "Sign me up for the newsletter"               | `POST /contact/sync` if new, `POST /contactLists` status 1                                   |
| `activecampaign_unsubscribe`       | customer_update    | "Stop emailing me" (one list or all)          | `GET /contacts/{id}`, `POST /contactLists` status 2 per list                                 |
| `activecampaign_add_note`          | note               | Leave context for the team (contact or deal)  | `POST /notes` (`reltype` `Subscriber` / `Deal`)                                              |
| `activecampaign_track_event`       | other_write        | Record a custom event (only when configured)  | `POST https://trackcmp.net/event` (form data)                                                |
| `activecampaign_create_deal`       | other_write        | Open a deal for a quote/demo (finds first)    | `GET /contacts/{id}/deals`, `GET /dealGroups`, `POST /deals`                                 |
| `activecampaign_move_deal_stage`   | other_write        | Move the customer's deal to another stage     | `GET /contacts/{id}/deals`, `PUT /deals/{id}` (group + stage)                                |

Rules the tools enforce (not the prompt):

- Lists, tags, custom fields, pipelines and stages are matched by name (case/accents ignored);
  ambiguous names return the candidates, unknown ones the available names. Tags are never
  created: a tag is account set-up and can start automations.
- `create_deal` returns the customer's open deal with the same title instead of creating a
  duplicate; value is taken in normal units and sent in cents; the first stage of the only
  pipeline is the default. When the pipeline does not auto-assign, the API user owns the deal.
- `create_deal` for a customer ignores `stage` and `value` (listed in `ignored`): their deal
  starts at the first stage with no value; staff set those.
- `move_deal_stage` is staff only (playground): a customer moving their own deal would change
  business state. It moves the contact's own (primary-contact) open deals, within the deal's
  pipeline; won/lost deals are refused.
- `get_contact` returns custom field values to staff only (they are the team's own data).
- `subscribe_to_list` (an opt-in) runs only for the verified customer's own email: never for
  staff or the model typing an address, since consent is the customer's own word.
  `unsubscribe` also works for staff.
- `unsubscribe` with no list leaves every list the contact is active or unconfirmed on, and
  reports which lists were done if one fails halfway. Already unsubscribed / not a contact is a
  success, not an error.
- `subscribe_to_list` reports ActiveCampaign's refusal to resubscribe someone who unsubscribed
  (needs the resubscribe permission) as a `PRECONDITION` with a next step.

### Risk classes and approval

`unsubscribe` and `subscribe_to_list` are `customer_update`: a consent change on the customer's
own record. That category runs by default, so an opt-out is honoured at once; it is deliberately
not `destructive` (always held). If an owner switches "customer updates" to approval, opt-outs
wait too; the docs page recommends leaving it off. Tags, events and deals are `other_write`
(they can start automations; no money moves); notes are `note`.

## Verified customer only

Every tool acts only for the customer whose email core verified for the conversation
(`_meta["chat.hay/customer"]`, see `mcp/lib/identity.js` and `@hay/plugin-sdk/identity`):
`verified` uses that email and refuses any other; `staff` (playground) uses the email given;
anyone else is refused before any ActiveCampaign call, and told to use the unsubscribe link in
any email. `get_contact` is also declared `customerData`.

## Unverified / assumptions

- All accounts are assumed to use an `*.api-us1.com` API host (the only form the docs show).
- `GET /tags?ids=` is documented on the contact-tags page but not on the list-tags page; the
  tool maps by id and falls back to `GET /tags/{id}` for anything missing.
- Whether `trackcmp.net/event` accepts event names that are not yet listed under Event Tracking
  is not documented; a refusal is relayed.

## Build & test

```bash
# from the repo root
npm run build --workspace=plugins/core/activecampaign
npm run test  --workspace=plugins/core/activecampaign
# mcp/ dependencies (not installed by the plugin build; see build-plugin anti-patterns)
cd plugins/core/activecampaign/mcp && npm install --omit=dev
```

Tests (`mcp/tests`) stub `fetch` and cover each tool's happy path, identity refusals, not-found,
auth failure, rate limiting and "no write when a check fails"; `tool-risk.test.js` boots the real
server and checks every tool is classified.
