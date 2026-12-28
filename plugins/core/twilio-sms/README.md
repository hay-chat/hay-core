# Twilio SMS Channel Plugin

SMS through the merchant's own Twilio account. Customers text the merchant's
Twilio number; Hay.chat's AI (or a person in the dashboard) answers by SMS from
the same number or Messaging Service.

- Plugin id `hay-channel-sms-twilio`, channel slug `sms`, customers `sms:<E.164>`.
- No host env vars, no Hay-level Twilio app: every merchant pastes their own credentials.

Docs used (checked 2026-12):

- Messaging: https://www.twilio.com/docs/messaging
- Message resource (send): https://www.twilio.com/docs/messaging/api/message-resource
- Incoming message webhook parameters: https://www.twilio.com/docs/messaging/guides/webhook-request
- Webhook security (`X-Twilio-Signature`): https://www.twilio.com/docs/usage/webhooks/webhooks-security
  and twilio-node `src/webhooks/webhooks.ts` (exact algorithm, port variants)
- Opt-out keywords / `OptOutType`: https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out
- Error 21610: https://www.twilio.com/docs/api/errors/21610 ; error body: https://www.twilio.com/docs/usage/twilios-response
- Segments: https://www.twilio.com/docs/glossary/what-sms-character-limit
- IncomingPhoneNumber: https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource
- Messaging Service: https://www.twilio.com/docs/messaging/api/service-resource

## Configuration

| Field                        | Notes                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `accountSid`                 | `AC` + 32 hex                                                                  |
| `authToken`                  | encrypted; always required, it is the HMAC key of every webhook                |
| `sender`                     | E.164 number (typed leniently, normalised) or Messaging Service SID `MG…`      |
| `apiKeySid` / `apiKeySecret` | advanced, optional pair; when set, REST calls use the key instead of the token |

`onValidateAuth` checks the token with `GET /Accounts/{sid}.json` (account must be
`active`), then the sender with the REST credentials: the number must be in
`IncomingPhoneNumbers` with SMS capability, or the Messaging Service must exist.
It fails outside development when `HAY_PUBLIC_URL` is not set.

## Setup checklist

Steps `twilio` (fields) and `webhook` (external link to the Twilio numbers page).
The status handler returns the webhook URL as the `webhook` step's message (so the
merchant can copy it) and marks it done when the number's `sms_url` (or the
Messaging Service's `inbound_request_url`, with `use_inbound_webhook_on_number`
off) equals it with POST.

The URL is core's per-org proxy route:
`${HAY_PUBLIC_URL}/v1/plugins/hay-channel-sms-twilio/webhook?organizationId=<org>`.

## Inbound (`POST /webhook`, public)

1. `X-Twilio-Signature` missing → 403 before anything else (logged at debug).
   Not configured → 503. A shared-key signature
   (`X-Twilio-Webhooks-Signature-Settings`), a non-form body, or a signature that
   is not `base64(HMAC-SHA1(authToken, url + sorted key+value))` over the
   configured URL (with/without default port) and the raw form body → 403.
   Twilio sends no timestamp, so there is no replay window: replays are
   absorbed by the `MessageSid` dedupe.
2. Dropped with an empty TwiML 200: another `AccountSid`, no `MessageSid`, a
   `From` that is not E.164 (WhatsApp, alphanumeric), a message not addressed to
   the configured number (`To`) / Messaging Service (`MessagingServiceSid`), empty text.
3. Keywords (whole body, case-insensitive, or `OptOutType` from Advanced Opt-Out):
   opt-out (STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPTOUT) records
   the number; opt-in (START, UNSTOP, YES) removes it; HELP/INFO is left to Twilio.
   None is forwarded. Messages from an opted-out number are dropped.
4. `messages.receive` with `from: sms:<E.164>`, `metadata.mid = MessageSid`
   (core dedupes), `metadata.phone = null` and `metadata.smsFrom = From`. A sender
   number can be spoofed, so it is not handed to tools as a verified identity.
   MMS media become a line such as `[Customer sent a photo]`.
   Core failure or no answer from core within 12 s → 500 (Twilio logs 11200).

## Opt-out list

`ctx.state` (capability `state`, encrypted at rest). The store allows ~500 keys,
so numbers live in 32 hashed buckets (JSON arrays), with writes serialised per
bucket in the worker. `/deliver` checks it before sending; a Twilio 21610 adds the
number. Fails closed: an unreadable list sends nothing (503, core retries), and a
worker without the state API sends nothing at all (500 `opt_out_list_unavailable`).

## Outbound (`POST /deliver`)

Core strips Markdown (`rendering.markdown: "plain"`). The text is normalised
(curly quotes, dashes, bullets, odd spaces → GSM-7, as Twilio Smart Encoding) and
split into parts of at most 4 segments (GSM-7: 160/153 per segment, extension
characters count 2; UCS-2: 70/67 code units), at paragraph, line, sentence, then
word boundaries; each part is measured on its own. Parts are separate Twilio
messages, 1 s apart. Each call times out after 10 s; a delivery stops after 22 s.

| Twilio answer                                            | `/deliver` reply                                          | Core                            |
| -------------------------------------------------------- | --------------------------------------------------------- | ------------------------------- |
| sent                                                     | 200 `{ success: true, providerMessageId: <last SM sid> }` | done                            |
| number on the opt-out list, or 21610                     | 200 `recipient_opted_out`                                 | no retry                        |
| opt-out list unreadable (nothing sent)                   | 503 `opt_out_check_failed`                                | retries                         |
| no state API, so no opt-out list (nothing sent)          | 500 `opt_out_list_unavailable`                            | no retry                        |
| 429 on the first part, `Retry-After` ≤ 5 s (default 1 s) | waited out here                                           | —                               |
| 429 on the first part, longer                            | 429 `rate_limited` + `Retry-After`                        | retries                         |
| connection refused / DNS failure, nothing sent           | 503 `twilio_unreachable`                                  | retries                         |
| 5xx, timeout, dropped connection                         | 500 `delivery_unconfirmed`                                | no retry (may have been queued) |
| 401 / 20003                                              | 200 `credentials_invalid`                                 | no retry                        |
| other 4xx                                                | 200 `twilio_<code>` (e.g. `twilio_21211`)                 | no retry                        |
| failure after some parts went out                        | 200 `partial_delivery`                                    | no retry                        |
| bad `to` (not `sms:+E.164`)                              | 400 `invalid_recipient`                                   | no retry                        |

## Limits

- Text only both ways (MMS described as a placeholder; reply attachments skipped).
- One sender per workspace; WhatsApp-over-Twilio is ignored.
- Webhook shared keys (HMAC-SHA256 Webhooks API) unsupported.
- Sender registration (A2P 10DLC, toll-free verification, Brazilian carrier rules)
  is the merchant's job.

## Development

```bash
npm run build --workspace=plugins/core/twilio-sms
npm run test  --workspace=plugins/core/twilio-sms
```
