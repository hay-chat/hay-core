# Telegram Channel Plugin

Connect a Telegram bot as a Hay channel. Customers message the bot; Hay.chat's
AI (or a person in the dashboard) answers in the same chat.

Bot API reference: https://core.telegram.org/bots/api

## How it works

1. **Setup.** The merchant creates a bot with @BotFather and pastes its token
   (`botToken`, encrypted). `onValidateAuth` checks it with `getMe` and calls
   `setWebhook` right away. Outside development (`NODE_ENV=development`) it
   fails when the API URL is not public HTTPS, since Telegram could never
   deliver messages.
2. **Webhook registration.** The webhook URL is core's per-org proxy route,
   `${HAY_PUBLIC_URL}/v1/plugins/hay-channel-telegram-bot/webhook?organizationId=<org>`,
   registered with `allowed_updates: ["message"]` and a `secret_token`.
   Telegram only delivers to public HTTPS on ports 443, 80, 88 or 8443; on any
   other API URL (local development) registration is skipped and logged.
   `getWebhookInfo` is read first: when the bot's webhook is this deployment's
   URL for **another organization** (the same bot connected twice), nothing is
   changed; validation fails with a clear message and `onStart` logs an error.
   `onStart` re-registers only when Telegram shows another URL;
   `onConfigUpdate` and validation always re-register with
   `drop_pending_updates: true`, so a re-connected bot does not answer a
   backlog. When `onConfigUpdate` sees a new token (or none), the previous
   bot's webhook is deleted if it still points at this org.
3. **Secret.** `secret_token` = HMAC-SHA256(botToken, `hay-telegram-webhook:<orgId>`)
   in hex. Nothing extra is stored; rotating the token in BotFather and saving
   it again rotates the secret. Every update must carry it in
   `X-Telegram-Bot-Api-Secret-Token` (SHA-256 digests compared with
   `timingSafeEqual`) or gets 401, logged at debug. The secret is checked
   before the "not configured" 503, so unauthenticated callers only ever see
   401. Telegram sends no signature or timestamp beyond this header.
4. **Inbound.** Only `message` updates in `private` chats from non-bot users
   are forwarded; groups, supergroups, channels, edits and other update types
   are acknowledged (200) and dropped, as are messages older than five
   minutes (`message.date`; a backlog after an outage), `/start` (with or
   without a deep-link payload: Telegram sends it when someone opens the bot)
   and bare commands such as `/help`. A command followed by text is forwarded
   as written. Text, or the caption of a media
   message, becomes the content. Media Hay.chat does not ingest yet (photo,
   video, voice, file, sticker, location, contact) is forwarded as a short line
   (`[Customer sent a photo]`) so the customer still gets an answer.
   `messages.receive` gets `from: telegram:<chatId>` and
   `metadata.mid: <botId>:<update_id>`; core claims the mid atomically, so a
   redelivered update is dropped. Core failures answer 500 so Telegram retries.
5. **Outbound (`/deliver`).** The AI's Markdown is split into parts of at most
   4096 characters (the `sendMessage` limit, at paragraph, line or word
   boundaries) and each part is sent with `parse_mode: "HTML"` (bold, italic,
   strike, code, http(s) links, headings, bullets; only `< > &` need
   escaping). A code block cut by the split is closed at the end of one part
   and reopened, same language, in the next. A part Telegram cannot parse is
   resent as plain text. Parts are sent one second apart (Telegram's
   one-message-per-second-per-chat guidance). Each Bot API call times out
   after 10 s and a delivery stops after 22 s, so core (which aborts /deliver
   at 30 s and treats that as final) always gets an answer.

## Delivery errors

| Telegram answer | `/deliver` reply | Core |
| --- | --- | --- |
| sent | 200 `{ success: true, providerMessageId: "<chatId>:<messageId>" }` | done |
| 429 on the first part, `retry_after` ≤ 5 s | waited out here, then retried | — |
| 429 on the first part, longer | 429 `rate_limited` + `Retry-After` | retries |
| 429 on a later part | waited out while the 22 s budget allows | — |
| connection refused / DNS failure, nothing sent | 503 `telegram_unreachable` | retries |
| 5xx, timeout, dropped connection | 500 `delivery_unconfirmed` | no retry (may have been sent) |
| 401 | 200 `bot_token_invalid` | no retry |
| 403 (blocked by the user) | 200 `bot_blocked` | no retry |
| other 4xx | 200 `telegram_<code>` | no retry |
| failure after some parts went out (budget spent included) | 200 `partial_delivery` | no retry (no duplicates) |

## Limits

- Text only outbound: attachments on a reply are skipped; a file-only reply
  answers `attachment_type_not_supported`.
- One bot per workspace, and one workspace per bot. Connecting a bot replaces
  any webhook it had (except another Hay.chat workspace's), so use a bot
  dedicated to Hay.chat.
- The webhook is not removed on disable (the runner also calls `onDisable`
  when an idle worker stops). A disabled plugin answers 404 and Telegram gives
  up after its retries; revoke the token in BotFather to stop the bot fully.

## Development

```bash
npm run build --workspace=plugins/core/telegram
npm run test  --workspace=plugins/core/telegram
```
