# TikTok channel (`hay-channel-tiktok-business`)

Answers TikTok direct messages from Hay.chat through TikTok's **Business Messaging API**
(part of TikTok API for Business). Shared-app model, like Instagram: one Hay.chat-owned
TikTok developer app serves every organisation; an organisation only clicks **Connect TikTok**.

**Status: built against TikTok's public reference, not yet run against the live API.**
TikTok grants Business Messaging access only after a security review, so the OAuth flow and
the webhook signature below are declared from the documentation and still have to be
confirmed with a real app (see "To confirm once TikTok grants access").

## What TikTok allows

| | |
|---|---|
| Access | Partner-gated. A developer app needs the **Business Messaging** permission, granted only after TikTok's Data Security & Privacy Review (2–4 weeks once the questionnaire is in). US accounts need a second, US-specific review. |
| Regions | Accounts registered in the **EEA, Switzerland or the UK are not supported**: API calls fail and their messages never arrive. US accounts only after the US review. Everywhere else (Brazil included) after the main review. A customer in the EEA/CH/UK writing to a supported account produces an `im_receive_msg_eu` event with no message in it. |
| Account type | A Verified Business Account or an account with Advanced Access; owner over 18. The account should accept direct messages from everyone, or each message request must first be accepted in the app. |
| Who starts | The customer. A business can never start a conversation. |
| Reply limits | Up to 10 messages in the 48 hours after the customer's first message; unlimited for 48 hours after each later customer message; then 3 more until the customer writes again. TikTok answers code `40064` when a send is not allowed. |
| Message types | Send: text (6,000 characters), JPG/PNG image (3 MB, by upload), own TikTok post, Q&A cards, typing / mark-as-read. Receive: text, image, video, sticker, emoji, shared post, reaction. |
| Rate limit | 10 requests per second across the Business Messaging endpoints. |
| Tokens | Access token valid 1 day, refresh token 1 year. |

This plugin handles **text in both directions**. Other inbound types are stored as a short
note (`[Customer sent a photo that Hay.chat can't show yet]`); reactions are ignored. A reply
typed in the TikTok app is stored as a human message so the AI stops answering over it.
Events whose `user_openid` is not the connected account are dropped. The 48-hour reply window
starts at the message `timestamp` (or the event `create_time`), read as seconds or
milliseconds; a missing or implausible time (before 2016, over an hour ahead) uses the
delivery time.

## Files

- `src/tiktok-client.ts` — the only module that knows TikTok's wire contract (endpoints,
  headers, return codes). Everything to re-check against the live API is here.
- `src/events.ts` — parses webhook events. `src/webhook.ts` — inbound. `src/deliver.ts` — outbound.
- `src/index.ts` — config, OAuth declaration, routes, `onConnected` (routing key = the
  account's `open_id`).

## Server configuration

| Variable | Value |
|---|---|
| `TIKTOK_CLIENT_ID` | The developer app's **App ID** |
| `TIKTOK_CLIENT_SECRET` | The developer app's **Secret** (also signs webhooks) |

Registered with TikTok (My Apps → App Detail → Basic Information):

- **TikTok account holder redirect URL**: `https://<api-host>/oauth/callback/` — TikTok requires
  the trailing slash, HTTPS, no port, no query string.
- **Webhook callback URL** (set once per app, with the API, not in the portal):

  ```bash
  curl -X POST 'https://business-api.tiktok.com/open_api/v1.3/business/webhook/update/' \
    -H 'Content-Type: application/json' \
    -d '{"app_id":"<App ID>","secret":"<Secret>","event_type":"DIRECT_MESSAGE",
         "callback_url":"https://<api-host>/v1/plugins/hay-channel-tiktok-business/webhook"}'
  ```

  One subscription covers every account that authorises the app.

## How TikTok differs from the standards

Both are declared in `src/index.ts` with generic options of the plugin SDK; Core runs them.

**Webhook signature.** TikTok sends `TikTok-Signature: t=<unix seconds>,s=<hex>` where
`s = HMAC-SHA256(app secret, "<t>.<raw request body>")`. Declared as the
`sha256-hmac-timestamped` format with `signatureKey: "s"`: Core verifies it over the raw bytes
with a constant-time compare and rejects a `t` more than five minutes from now, then routes
the event by `user_openid` to the organisation that connected that account.

**OAuth 2.0.** Five differences, one option each:

| Step | TikTok | Option |
|---|---|---|
| Authorize URL | `https://www.tiktok.com/v2/auth/authorize/?client_key=<App ID>&scope=a,b&response_type=code&redirect_uri=…&state=…` | `clientIdParam: "client_key"` |
| Redirect URL | must end with `/` | `redirectUriTrailingSlash: true` |
| Code exchange | JSON POST with the code as `auth_code` | `tokenRequestFormat: "json"`, `codeParam: "auth_code"` |
| Token response | `{ code, message, request_id, data: { access_token, refresh_token, expires_in, refresh_token_expires_in, open_id, scope } }`; errors are HTTP 200 with a non-zero `code` | `tokenResponse: { dataPath: "data", errorCodePath: "code" }` |
| Renewal | JSON POST `{ grant_type: "refresh_token", refresh_token, client_id, client_secret }` to `/open_api/v1.3/tt_user/oauth2/refresh_token/`, same wrapped response, returns a new refresh token | `refreshTokenUrl` |

Core keeps the extra scalar fields of `data` in the stored credentials, so `open_id` is there
for `onConnected`: it is the `business_id` of every API call and the webhook routing key.

## To confirm once TikTok grants access

1. The exact authorize URL the portal generates. **The authorize parameter names
   (`client_key`, `scope`, `redirect_uri`, `state`, `disable_auto_auth`) are taken from the
   documentation and have not been checked against a live app**, nor whether a `scope`
   parameter narrows the permissions selected for the app. Core also sends the PKCE
   parameters (`code_challenge`, `code_challenge_method`, and `code_verifier` on the
   exchange) on every flow; TikTok's documentation does not mention them, so confirm it
   ignores them.
2. That `open_id` in the token response equals `user_openid` in webhook events.
3. The return code for a send outside the allowed window (`40064` is the documented
   "blocked by direct message rules" code) and for an EEA/CH/UK account (`40001` assumed).
4. That errors really arrive as HTTP 200 with a non-zero `code`.
5. That `conversation_id` stays the same once the account answers a message request
   (Hay.chat uses it as the customer's address).
6. That `message_tag.source` is `API` on the `im_send_msg` echo of Hay.chat's own sends.
7. TikTok's webhook retry policy and whether a retried delivery is re-signed with a new `t`.

## Not covered (separate plugins)

- **TikTok Shop customer messages** are a different system: TikTok Shop Partner Center app,
  Customer Service API, seller authorisation per shop and region. This plugin cannot read them.
- **Comments** need the Accounts API comment scopes (`comment.list`, `comment.list.manage`)
  and the comment webhook event. Private replies to comments by DM ("Comment-to-Message")
  exist only for accounts registered in the US, Vietnam, Indonesia and Thailand.

## Documentation used

All under `https://business-api.tiktok.com/portal/docs?id=`:
`1832184145137922` access and regions · `1832184206708737` security review ·
`1832184159540418` authorization · `1832209711206401` redirect URL rules ·
`1832184175482945` tokens · `1832190670631937` webhook events ·
`1759978341579777` webhook signature · `1832184470423554` webhook subscription ·
`1832184403754242` send · `1854823717597185` messaging limits ·
`1832184306529874` return codes · `1762228399168514` account profile.

## Development

```bash
npm run build --workspace=plugins/core/tiktok
npm run test  --workspace=plugins/core/tiktok
```
