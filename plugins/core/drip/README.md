# Drip plugin

Connects [Drip](https://www.drip.com) (e-commerce email marketing) to Hay so the agent can look a
customer up as a subscriber, capture a lead from the chat, keep the subscriber's details and tags
current, record custom events that drive Drip workflows, put a customer on an email series campaign
or workflow, and unsubscribe them from all mailings when they ask.

Out of scope: broadcasts, campaign/workflow editing, deleting subscribers, orders and shopper
activity (the store platform sends those), SMS, and webhooks.

## How it connects

Drip REST API v2, base `https://api.getdrip.com/v2/:account_id`. Private integrations authenticate
with the user's personal **API token** as the username of HTTP Basic auth with an empty password
(https://developer.drip.com/#authentication). The merchant enters:

- **API token** (Drip → User Settings → API Token), stored encrypted. Changes are made as this user.
- **Account ID** (the number after `getdrip.com/` in the dashboard URL; a pasted dashboard URL is
  accepted).

On save Hay checks both with `GET /v2/accounts/:account_id` (401 → bad token, 403/404 → wrong
account ID). Requests carry a neutral `User-Agent` (Drip asks for one); nothing identifies Hay,
the merchant or the customer beyond the API call itself.

Settings: **Lead event name** (custom event recorded for chat leads, default
`Lead captured in chat`) and **Campaigns and workflows the agent may start** (comma-separated
names; empty = none, so the merchant opts in explicitly).

No server env vars are needed.

### Follow-up: OAuth2

Drip supports OAuth2 for public integrations: register an app with Drip to get a client id/secret
and a callback URL, authorize at `https://www.getdrip.com/oauth/authorize`, exchange the code at
`POST https://www.getdrip.com/oauth/token`, then send `Authorization: Bearer <token>`. Tokens do
not expire (no refresh). The account ID is still needed per request (`GET /v2/accounts` lists the
accounts a token can reach). Moving to OAuth means `register.auth.oauth2` with
`DRIP_CLIENT_ID` / `DRIP_CLIENT_SECRET` server env vars, `www.getdrip.com` in `oauthHosts`, and an
account picker or account-ID field. Not done now: it needs a Drip app registration.

## Tools

One tool per support step, not per endpoint. Names are prefixed `drip_`.

| Tool                   | Risk                | What it does                                                                                                                                                                                                                   |
| ---------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `drip_find_subscriber` | read, customer data | Email → status (active/unsubscribed), deliverable, name, tags, custom fields, lifetime value (cents → amount), lead score, consent, and the email series campaigns they are active on (named).                                    |
| `drip_capture_lead`    | `customer_update`   | Lead capture, open to unverified visitors: creates the subscriber (name, phone, location, tags, custom fields, GDPR consent when stated) and records the lead event. Existing subscriber not owned by the caller: event only. |
| `drip_save_subscriber` | `customer_update`   | Updates an existing subscriber's name, phone, address, time zone, custom fields or email (`new_email`). Never tags or status.                                                                                                    |
| `drip_tag_subscriber`  | `customer_update`   | Adds/removes tags in one `POST /subscribers` (`tags` / `remove_tags`) after checking the subscriber exists.                                                                                                                     |
| `drip_record_event`    | `other_write`       | Records a custom event (default `Contacted support`) with properties on an existing subscriber.                                                                                                                               |
| `drip_unsubscribe`     | `customer_update`   | `POST /subscribers/:email/unsubscribe_all`. Idempotent: already-unsubscribed is a success with no write.                                                                                                                       |
| `drip_list_sequences`  | read                | Active email series campaigns and workflows the merchant allowed.                                                                                                                                                               |
| `drip_start_sequence`  | `other_write`       | Verified customer only (not staff): subscribes to an allowed active email series campaign or starts an allowed active workflow, by name (ambiguous → candidates). Refuses unsubscribed customers.                               |

Why `drip_unsubscribe` is `customer_update` and not `destructive`: it is the customer's own request
to stop email and must take effect at once; `destructive` is always held for approval, which would
keep mailing someone who asked to stop. It only reduces what is sent and checks identity first.
Recording events and starting sequences can make Drip send email, hence `other_write`.

Access rules (`mcp/lib/access.js`, `@hay/plugin-sdk/identity`): every tool that reads or changes
an existing subscriber runs only for staff or the verified customer, on their own email.
`drip_capture_lead` is open (it is a signup form); for an email that already belongs to someone
else it only records the lead event, changes nothing else and answers exactly as for a new lead,
so nothing about the subscriber leaks. No tool sends `status`, so nothing resubscribes anyone.
Consent is the customer's own word: `consent_to_marketing: true` is saved (`eu_consent: granted`)
only when the caller is the verified customer with that email, never for staff or an unverified
visitor (a `false` is always kept), and `drip_start_sequence` runs only for the verified customer,
not staff. `drip_find_subscriber` returns custom fields, lifetime value, lead score and the
prospect flag to staff only: they are the merchant's own data about the customer.
Custom fields are matched against `GET /custom_field_identifiers` and unknown ones are refused, so
the agent never creates stray fields.

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next tool, `BAD_INPUT` (relays Drip's validation messages), `PRECONDITION`, `AUTH_FAILED`,
`SCOPE_MISSING`, `RATE_LIMITED`, `PROVIDER_DOWN`, and `OUTCOME_UNKNOWN` when a write failed in a way
that may still have saved it. Writes are never retried except on 429.

### Limits

3,600 requests an hour per account; concurrent updates to one subscriber are refused with a 429
("Too many concurrent requests for the same subscriber"), retried twice with backoff.

## Build & test

```bash
npm run build --workspace=plugins/core/drip   # tsc for src/
npm test      --workspace=plugins/core/drip   # vitest: mocked-fetch unit tests + stdio list-tools smoke
```

`mcp/` is plain runtime JavaScript (`@modelcontextprotocol/sdk` + `zod` only, native `fetch`);
`scripts/build-plugins.sh` runs `npm install` inside it at build time.

## Assumptions to verify against a live account

Checked against developer.drip.com; there were no credentials to test a live call.

- `POST /subscribers` without `status` leaves an unsubscribed subscriber unsubscribed (the docs
  describe `status` as optional; they do not say an update reactivates).
- `POST /subscribers` returns the subscriber's tags after `tags` / `remove_tags` are applied (if
  not, the tool computes them).
- `unsubscribe_all` returns the subscriber with `status: "unsubscribed"` straight away.
- Subscribing someone with no subscriber record to a campaign or workflow creates the subscriber.
- `campaign_subscriptions` statuses other than `active` (e.g. removed) are ignored.

Docs used (single-page reference, https://developer.drip.com/):

- https://developer.drip.com/#authentication
- https://developer.drip.com/#rate-limiting
- https://developer.drip.com/#errors
- https://developer.drip.com/#fetch-an-account
- https://developer.drip.com/#subscribers (create or update, fetch, unsubscribe from all mailings)
- https://developer.drip.com/#tags
- https://developer.drip.com/#events
- https://developer.drip.com/#custom-fields
- https://developer.drip.com/#campaigns (list, subscribe someone, campaign subscriptions)
- https://developer.drip.com/#workflows (list, start someone on a workflow)
