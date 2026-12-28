# Shopify plugin

Connect a Shopify store to Hay so the agent can answer order/customer/product
questions and take actions (cancel, refund, update address) via the Shopify
Admin API. Two connection modes, chosen by the **Connection mode** (`authMode`)
setting:

## Managed (recommended) — `authMode = "oauth"`

One-click connect via hay.chat's Shopify App Store app. No app to create.

1. In the plugin settings, keep **Connection mode: Managed**, enter your
   **Store domain** (`yourstore.myshopify.com`), and save.
2. Click **Connect with Shopify** and approve the permissions on Shopify.
3. Done — Hay stores the access token and starts the MCP server.

**Operator setup (hay.chat side, once):**

- Set `SHOPIFY_OAUTH_CLIENT_ID` / `SHOPIFY_OAUTH_CLIENT_SECRET` (the App Store
  app's credentials) in the server env.
- Add `${API_URL}/oauth/callback` (e.g. `https://eu.hay.chat/oauth/callback`) to
  the Shopify app's **Allowed redirection URL(s)**.
- Hay substitutes the per-merchant `{shop}` into the authorize/token URLs
  automatically (generic `{shop}` support added in `oauth.service.ts`).

### Access tokens (application-only)

Shopify stops accepting non-expiring offline tokens from public apps (new
installs blocked 1 January 2027, API calls refused 1 April 2027). Hay uses
[application-only access tokens](https://shopify.dev/docs/apps/build/authentication-authorization/application-only-access-tokens):
one hour long, requested by Core with a JWT signed by the app's private key, and
renewed by Core. Expiring offline tokens are not used because the embedded app
(`hay-shopify-app`) is the same Shopify app, and each token exchange it makes
retires every other refresh token for that store.

Set up, in this order:

1. `node scripts/generate-client-assertion-key.mjs <private-key-file>`
2. Dev Dashboard → the app → Settings → Credentials → Public keys → **Add key**:
   paste the printed public JWK (it has `kid`, `alg: "RS256"`, `use: "sig"`).
   Shopify refuses new ES256 keys, so the script generates an RSA one.
3. Set `SHOPIFY_APP_PRIVATE_KEY` to the private file's single line, delete the
   file, and restart the server.

Stores connected earlier move over on their own: Core checks that the stored
token works on the configured shop, then replaces it. This overwrites the old
token. Without the key, nothing changes and the log says it is not configured.

The refresh cron is a no-op in this mode.

## Self-hosted — `authMode = "self_hosted"`

For users who run their own Hay and create their own Shopify app. Because Shopify
[retired legacy custom apps (Jan 2026)](https://changelog.shopify.com/posts/legacy-custom-apps-can-t-be-created-after-january-1-2026),
this uses the [client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant),
whose tokens **expire every 24h** — the plugin refreshes them automatically.

1. Create a Shopify Partners account + an app in the **Dev Dashboard**; configure
   Admin API scopes; install it on your store.
2. In the plugin settings, set **Connection mode: Self-hosted** and enter your
   **Store domain**, **Client ID**, and **Client secret**.
3. Hay mints a token immediately and **refreshes it every 20 hours** via the
   `refresh_shopify_token` cron (HAY-221).

## Tools (MCP)

Admin GraphQL (version `apiVersion`, default `2026-04`), mode-agnostic:

- **Orders** — get / by-name / status / list-by-customer / search; **cancel**,
  **refund**, **add-note** (write).
- **Fulfillments** — tracking / WISMO.
- **Customers** — find-by-email / by-identifier / get; **update**, **address
  create + update** (write).
- **Products** — get / by-handle / search.
- **Inventory** — stock check by variant id or SKU.
- **Shop** — `shopify_get_shop` (connectivity check).

> Several Admin API specifics for `2026-04` are marked `// TODO(HAY-219 §8)` in the
> tool files and must be confirmed against a real dev store (see `tasks/HAY-219-plan.md` §8).

## Chargeback disputes (`disputes` capability)

Shopify Payments stores only. On start the plugin subscribes `DISPUTES_CREATE` /
`DISPUTES_UPDATE` webhooks (only when `HAY_API_URL` is public https) and syncs the
last 120 days of disputes; a cron re-syncs every 6h. Webhook bodies are hints: each
dispute is re-read with the shop's token. "Attach as draft" on the Evidence page
uploads the pack into `customerCommunicationFile` (or `uncategorizedFile` when the
merchant already used it) and adds a note to `uncategorizedText`. Hay.chat never
submits; the merchant reviews and submits in the Shopify admin. Needs the
`read_shopify_payments_disputes`, `read_shopify_payments_dispute_evidences` and
`write_shopify_payments_dispute_evidences` scopes (re-consent). See `DISPUTES.md`.
