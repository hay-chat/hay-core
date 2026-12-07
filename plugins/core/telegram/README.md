# Telegram Channel Plugin

Connect a Telegram bot as a Hay channel. Customers message the bot; Hay.chat's
AI (or a person in the dashboard) answers in the same chat.

Bot API reference: https://core.telegram.org/bots/api

## How it works

1. **Setup.** The merchant creates a bot with @BotFather and pastes its token
   (`botToken`, encrypted). `onValidateAuth` checks it with `getMe` and calls
   `setWebhook` right away.
2. **Webhook registration.** The webhook URL is core's per-org proxy route,
   `${HAY_PUBLIC_URL}/v1/plugins/hay-channel-telegram-bot/webhook?organizationId=<org>`,
   registered with `allowed_updates: ["message"]` and a `secret_token`.
   Telegram only delivers to public HTTPS on ports 443, 80, 88 or 8443; on any
   other API URL (local development) registration is skipped and logged.
   `onStart` re-registers only when `getWebhookInfo` shows another URL;
   `onConfigUpdate` and validation always re-register.
3. **Secret.** `secret_token` = HMAC-SHA256(botToken, `hay-telegram-webhook:<orgId>`)
   in hex. Nothing extra is stored; rotating the token in BotFather and saving
   it again rotates the secret. Every update must carry it in
   `X-Telegram-Bot-Api-Secret-Token` (constant-time compare) or gets 401.
   Telegram sends no signature or timestamp beyond this header.
4. **Inbound.** Only `message` updates in `private` chats from non-bot users
   are forwarded; groups, supergroups, channels, edits and other update types
   are acknowledged (200) and dropped. Text, or the caption of a media
   message, becomes the content. Media Hay.chat does not ingest yet (photo,
   video, voice, file, sticker, location, contact) is forwarded as a short line
   (`[Customer sent a photo]`) so the customer still gets an answer.
   `messages.receive` gets `from: telegram:<chatId>` and
   `metadata.mid: <botId>:<update_id>`; core claims the mid atomically, so a
   redelivered update is dropped. Core failures answer 500 so Telegram retries.
5. **Outbound (`/deliver`).** The AI's Markdown is split into parts of at most
   4096 characters (the `sendMessage` limit, at paragraph, line or word
   boundaries) and each part is sent with `parse_mode: "HTML"` (bold, italic,
   strike, code, links, headings, bullets; only `< > &` need escaping). A part
   Telegram cannot parse is resent as plain text.

## Delivery errors

| Telegram answer | `/deliver` reply | Core |
| --- | --- | --- |
| sent | 200 `{ success: true, providerMessageId: "<chatId>:<messageId>" }` | done |
| 429, `retry_after` ≤ 5 s | waited out here once, then retried | — |
| 429, longer, nothing sent | 429 `rate_limited` + `Retry-After` | retries |
| 5xx, nothing sent | 503 `telegram_unavailable` | retries |
| 401 | 200 `bot_token_invalid` | no retry |
| 403 (blocked by the user) | 200 `bot_blocked` | no retry |
| other 4xx | 200 `telegram_<code>` | no retry |
| failure after some parts went out | 200 `partial_delivery` | no retry (no duplicates) |
| no answer (network) | 500 `network_error` | no retry (may have been sent) |

## Limits

- Text only outbound: attachments on a reply are skipped; a file-only reply
  answers `attachment_type_not_supported`.
- One bot per workspace. Connecting a bot replaces any webhook it had, so use a
  bot dedicated to Hay.chat.
- The webhook is not removed on disable (the runner also calls `onDisable`
  when an idle worker stops). A disabled plugin answers 404 and Telegram gives
  up after its retries; revoke the token in BotFather to stop the bot fully.

## Development

```bash
npm run build --workspace=plugins/core/telegram
npm run test  --workspace=plugins/core/telegram
```
