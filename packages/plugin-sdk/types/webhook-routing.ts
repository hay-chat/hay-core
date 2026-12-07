/**
 * Hay Plugin SDK - Webhook Routing Types
 *
 * Types for a plugin-declared, fully generic webhook routing strategy.
 *
 * Some providers (e.g. shared-app channel integrations) deliver every org's
 * events to a SINGLE shared webhook URL that carries no org identifier. The
 * plugin DECLARES — as plain data — how Hay Core should:
 *
 *   1. verify the request signature,
 *   2. answer a verification handshake (GET challenge),
 *   3. extract per-event routing keys from the payload,
 *
 * and Core executes that strategy blindly to fan the single webhook out to the
 * right per-org workers. Core never learns which provider this is; all
 * provider-specific knowledge stays in the declaration.
 *
 * @module @hay/plugin-sdk/types/webhook-routing
 */

/**
 * Signature verification descriptor.
 *
 * Core reads the secret from `process.env[secretEnv]` and verifies the EXACT
 * raw request bytes using the declared format:
 *
 *   - `"sha256-hmac"`: HMAC-SHA256 of the body, lowercase hex, compared
 *     timing-safe against the named header (an optional `sha256=` prefix is
 *     stripped first). Used by Meta-style providers.
 *   - `"sha256-hmac-base64"`: the same HMAC, base64-encoded in `header`
 *     (Shopify's `x-shopify-hmac-sha256`).
 *   - `"svix"`: the Standard Webhooks / Svix scheme (Resend and others).
 *     `header` must be `svix-signature`; Core also reads `svix-id` and
 *     `svix-timestamp`, signs `${id}.${timestamp}.${body}` with the
 *     base64-decoded secret (`whsec_` prefix stripped), compares against any
 *     `v1,<base64>` entry in the header and rejects timestamps more than five
 *     minutes from now.
 *   - `"sha256-hmac-timestamped"`: `header` carries comma-separated
 *     `key=value` pairs, `t=<unix seconds>,<signatureKey>=<hex>`, where the
 *     signature is the HMAC-SHA256 of `${t}.${body}` (Stripe's `t=…,v1=…`
 *     scheme; TikTok uses `t=…,s=…`). Any entry under `signatureKey` that
 *     matches accepts the request; a missing or non-integer `t`, or one more
 *     than five minutes from now, rejects it.
 */
export interface WebhookSignatureDescriptor {
  /** Request header carrying the signature (e.g. "x-hub-signature-256", "svix-signature"). */
  header: string;

  /** Signature format. */
  format: "sha256-hmac" | "sha256-hmac-base64" | "svix" | "sha256-hmac-timestamped";

  /**
   * For `"sha256-hmac-timestamped"` only: the key of the signature pair in the
   * header (default `"v1"`).
   */
  signatureKey?: string;

  /**
   * Name of the environment variable holding the shared signing secret.
   * Must be present in the plugin manifest `env` allowlist.
   */
  secretEnv: string;
}

/**
 * Verification-challenge (GET handshake) descriptor.
 *
 * On a GET to the webhook URL, Core echoes the `challengeParam` query value
 * when `modeParam` equals "subscribe" and the supplied verify token matches the
 * plugin's configured/declared verify token.
 */
export interface WebhookVerificationChallengeDescriptor {
  /** Query param naming the handshake mode (e.g. "hub.mode"). */
  modeParam: string;

  /** Query param carrying the caller's verify token (e.g. "hub.verify_token"). */
  verifyTokenParam: string;

  /** Query param carrying the challenge to echo back (e.g. "hub.challenge"). */
  challengeParam: string;

  /**
   * Config field name on the plugin instance holding the expected verify token.
   * For a shared-app model this is typically a single shared token, so prefer
   * `verifyTokenEnv`; this field exists for per-instance tokens.
   */
  verifyTokenConfigField?: string;

  /**
   * Environment variable holding the expected verify token. Used by the
   * shared-app model where one token guards the single shared URL. Must be in
   * the plugin manifest `env` allowlist.
   */
  verifyTokenEnv?: string;
}

/**
 * Route-key extraction descriptor.
 *
 * A MINIMAL, no-eval extractor: `itemsPath` is a dot-path to an array on the
 * parsed JSON body (e.g. "entry"); `keyPath` is a dot-path to the routing key
 * on each array item (e.g. "id"). No code execution, no DSL.
 */
export interface WebhookRouteKeyPathDescriptor {
  /**
   * Dot-path to the array of events on the parsed body (e.g. "entry"). The
   * special value `"."` means the body itself is one event (providers that send
   * a single object per delivery); it is routed by `keyPath` and forwarded whole.
   */
  itemsPath: string;

  /**
   * Dot-path to the routing key on each event item (e.g. "id"). The special
   * value `"."` means the item itself is the key — for providers whose event
   * carries a plain array of strings (e.g. a list of recipient addresses).
   */
  keyPath: string;

  /**
   * Optional normalisation applied to every extracted key (item-level and
   * nested) before the owner lookup. Plugins register keys in the same
   * normalised form.
   *
   *   - `"email-address"`: takes the bare address out of `Name <user@host>`
   *     or `user@host`, lowercases it and drops any `+tag` sub-address, so
   *     `"Acme" <Support+c42@Acme.com>` → `support@acme.com`. Keys without
   *     an `@` are dropped.
   */
  keyTransform?: "email-address";

  /**
   * Optional sub-array inside each item, routed (and filtered) per element.
   *
   * `itemsPath` is a dot-path on each item to a sub-array (e.g. "changes");
   * `keyPath` is a dot-path on each sub-item to its own routing key (e.g.
   * "value.metadata.phone_number_id"). When declared, Core splits each item
   * by sub-item owner:
   *
   *   - sub-items whose nested key resolves to an org go to that org;
   *   - sub-items whose nested key is UNKNOWN are dropped — they never fall
   *     back to the item-level owner;
   *   - sub-items with NO nested key (account-level events) go to the
   *     item-level (`keyPath`) owner;
   *   - each org receives one clone of the item containing only its own
   *     sub-items.
   *
   * Items whose sub-array is missing or not an array are routed whole by the
   * item-level key, exactly as if `nested` were not declared.
   */
  nested?: { itemsPath: string; keyPath: string };
}

/**
 * Deauthorization / data-deletion callback descriptor.
 *
 * Some providers notify the app when a user removes it (deauthorize) or asks
 * for their data to be deleted by POSTing a form field that holds a signed
 * request: `<base64url HMAC-SHA256 signature>.<base64url JSON payload>`, signed
 * with the shared app secret. When declared, Core serves these no-org
 * endpoints on the plugin's URL space:
 *
 *   POST /v1/plugins/:pluginId/deauthorize
 *   POST /v1/plugins/:pluginId/data-deletion        → `{ url, confirmation_code }`
 *   GET  /v1/plugins/:pluginId/data-deletion?code=  → deletion status page
 *
 * Core verifies the signed request, reads the routing key from the decoded
 * payload at `keyPath`, resolves the owning org from the keys returned by
 * `onConnected`, and disconnects that org's instance (clears its credentials
 * and routing keys).
 */
export interface WebhookDeauthorizationDescriptor {
  /** Signed-request encoding. Only `<sig>.<payload>` HMAC-SHA256 is supported. */
  format: "signed-request";

  /** Form/body field carrying the signed request (e.g. "signed_request"). */
  param: string;

  /**
   * Environment variable holding the signing secret. Must be present in the
   * plugin manifest `env` allowlist.
   */
  secretEnv: string;

  /** Dot-path to the routing key on the decoded payload (e.g. "user_id"). */
  keyPath: string;
}

/**
 * Replay / re-delivery deduplication descriptor (opt-in).
 *
 * Declares where a verified delivery's dedupe key comes from. Core claims
 * `pluginId + orgId + key` once per routed org for `windowSeconds`; a repeat
 * inside the window is acknowledged with 200 `{ duplicate: true }` and not
 * forwarded. If forwarding to an org fails, that org's claim is released so
 * the provider's retry is accepted.
 *
 *   - `"header"`: the value of a request header (e.g. a delivery id).
 *   - `"body-path"`: a dot-path to a string or number on the parsed body.
 *   - `"raw-body"`: a digest of the exact signed bytes. Only declare this
 *     when every legitimate delivery carries a unique id or timestamp, so
 *     identical bytes can only be a re-delivery.
 *
 * A delivery with no key (missing header or path) is processed without
 * deduplication. Leave `dedupe` out when the provider can legitimately send
 * the same bytes twice and gives no delivery id.
 */
export type WebhookDedupeDescriptor = (
  | { source: "header"; header: string }
  | { source: "body-path"; path: string }
  | { source: "raw-body" }
) & {
  /** How long a key is remembered, in seconds (default 600, max 604800). */
  windowSeconds?: number;
};

/**
 * Full webhook routing strategy a plugin declares via `register.webhookRouting`.
 */
export interface WebhookRoutingDescriptor {
  signature: WebhookSignatureDescriptor;
  verificationChallenge?: WebhookVerificationChallengeDescriptor;
  routeKeyPath: WebhookRouteKeyPathDescriptor;
  deauthorization?: WebhookDeauthorizationDescriptor;
  dedupe?: WebhookDedupeDescriptor;

  /**
   * When Core answers the provider (optional, defaults to `"immediate"`).
   *
   * - `"immediate"`: Core answers 200 as soon as the delivery is verified and
   *   routed, then forwards it to the org workers. A worker that fails after
   *   that loses the event unless the provider re-sends it by itself.
   * - `"after-forward"`: Core forwards first and answers 200 only when every
   *   routed org's worker accepted the delivery. If one fails or times out,
   *   Core answers 503 with `Retry-After` and releases that delivery's dedupe
   *   claims for the failed orgs, so the provider's retry is accepted.
   *
   * Declare `"after-forward"` only for providers that retry a non-2xx answer,
   * and keep the plugin's `/webhook` route fast (it has up to 30 seconds, and
   * the provider's own timeout is usually shorter). Declare `dedupe` with it
   * when one delivery can reach several orgs: an org that accepted the
   * delivery then skips the retry caused by another org's failure.
   */
  ack?: "immediate" | "after-forward";
}
