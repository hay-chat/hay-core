/**
 * Shopify Plugin — HAY-219 (managed OAuth) + HAY-221 (self-hosted cron) +
 * presales catalog sync (product recommendations).
 *
 * Supports TWO connection modes, selected by the `authMode` config field:
 *
 * - **Managed** (`authMode = "oauth"`, default): the merchant connects via
 *   hay.chat's Shopify App Store app with one click. Hay Core runs the
 *   authorization_code OAuth flow using the shared SHOPIFY_OAUTH_CLIENT_ID /
 *   SHOPIFY_OAUTH_CLIENT_SECRET server env credentials. With
 *   SHOPIFY_APP_PRIVATE_KEY set, Core then uses application-only access: tokens
 *   lasting an hour that it requests with a JWT signed by that key and replaces
 *   before they expire (no refresh token, which hay.chat's embedded Shopify app
 *   would retire: both are one Shopify app). Without the key, Core keeps the
 *   offline token from the connect, which Shopify stops accepting for public
 *   apps on 1 April 2027.
 *
 * - **Self-hosted** (`authMode = "self_hosted"`): the merchant creates their own
 *   Shopify Dev Dashboard app and pastes its Client ID + secret. The plugin runs
 *   the client-credentials grant (24h tokens) and a cron refreshes them (HAY-221).
 *
 * Both modes feed the same Shopify Admin GraphQL MCP server (`./mcp`), which only
 * ever sees SHOPIFY_SHOP + SHOPIFY_ACCESS_TOKEN + SHOPIFY_API_VERSION.
 *
 * When the `products` capability is enabled, `onStart` also runs a background
 * bulk catalog sync — paging Admin GraphQL Products and pushing CanonicalProduct
 * batches to core via `ctx.productSource.upsert(...)` — so the agent's
 * `recommend_products` tool can search the merchant's real catalog. Re-sync is
 * driven by core's product-source coordinator, which keeps this worker alive and
 * re-invokes `onStart` on its schedule.
 *
 * @see https://shopify.dev/docs/apps/build/authentication-authorization
 */

import {
  defineHayPlugin,
  DISPUTE_EVIDENCE_FILE_PREFIX,
  DISPUTE_EVIDENCE_ROUTE,
  type CanonicalDispute,
  type DisputeEvidenceRequest,
  type HayCronContext,
} from "@hay/plugin-sdk";
import {
  attachEvidence,
  createShopifyClient,
  disputeIdFromWebhook,
  ensureWebhooks,
  fetchDispute,
  syncRecentDisputes,
  toCanonical,
  webhookUrl,
  type ShopifyClient,
} from "./disputes.js";
import { cartPermalink } from "./buy-link.js";
import { complianceTopic, handleComplianceWebhook, pluginApiMutation } from "./compliance.js";
import type {
  CanonicalProduct,
  CanonicalVariant,
  HayProductSourceRuntimeAPI,
} from "@hay/plugin-sdk";

type AuthMode = "oauth" | "self_hosted";

/**
 * Strip protocol / trailing slash from a shop domain. Only *.myshopify.com hosts
 * are accepted, since credentials are sent to this host.
 */
function normalizeShopDomain(raw: string): string {
  const shop = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop)) {
    throw new Error("Store domain must look like mystore.myshopify.com");
  }
  return shop;
}

interface ShopifyToken {
  accessToken: string;
  /** Unix epoch seconds when the token expires. */
  expiresAt: number;
}

/**
 * Self-hosted only: perform the Shopify client credentials grant for a 24h token.
 *
 * @see https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant
 */
async function clientCredentialsGrant(
  shopDomain: string,
  clientId: string,
  clientSecret: string,
): Promise<ShopifyToken> {
  const shop = normalizeShopDomain(shopDomain);
  const url = `https://${shop}/admin/oauth/access_token`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
    }),
  });

  if (!response.ok) {
    throw new Error(`Shopify client credentials grant failed (HTTP ${response.status})`);
  }

  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error("Shopify token response did not include an access_token");
  }

  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 24 * 60 * 60;
  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;

  return { accessToken: data.access_token, expiresAt };
}

/** Read the self-hosted credential triple from config. */
function readSelfHostedCredentials(ctx: {
  config: { getOptional: <T = unknown>(key: string) => T | undefined };
}): { shopDomain: string; clientId: string; clientSecret: string } | null {
  const shopDomain = ctx.config.getOptional<string>("shopDomain");
  const clientId = ctx.config.getOptional<string>("clientId");
  const clientSecret = ctx.config.getOptional<string>("clientSecret");
  if (!shopDomain || !clientId || !clientSecret) return null;
  return { shopDomain, clientId, clientSecret };
}

/** The stored access token, unless it has an expiry that has passed. */
function unexpiredToken(ctx: {
  config: { getOptional: <T = unknown>(key: string) => T | undefined };
}): string | undefined {
  const expiresAt = Number(ctx.config.getOptional("expiresAt"));
  if (expiresAt && expiresAt <= Date.now() / 1000) return undefined;
  return ctx.config.getOptional<string>("accessToken");
}

function getAuthMode(ctx: {
  config: { getOptional: <T = unknown>(key: string) => T | undefined };
}): AuthMode {
  return ctx.config.getOptional<AuthMode>("authMode") === "self_hosted" ? "self_hosted" : "oauth";
}

// ============================================================================
// Catalog sync (products capability) — Admin GraphQL → CanonicalProduct
// ============================================================================

interface ShopifyVariantNode {
  id: string;
  title: string;
  sku?: string | null;
  barcode?: string | null;
  price: string;
  compareAtPrice?: string | null;
  position?: number;
  inventoryQuantity?: number | null;
  inventoryPolicy?: string;
  availableForSale?: boolean;
  // Weight moved off ProductVariant in recent Admin API versions; it now lives
  // under the variant's inventory item measurement.
  inventoryItem?: {
    measurement?: { weight?: { value?: number | null; unit?: string | null } | null } | null;
  } | null;
  selectedOptions?: Array<{ name: string; value: string }>;
  image?: { url?: string } | null;
}

interface ShopifyProductNode {
  id: string;
  handle: string;
  title: string;
  descriptionHtml?: string | null;
  vendor?: string | null;
  productType?: string | null;
  status?: "ACTIVE" | "DRAFT" | "ARCHIVED";
  tags?: string[];
  totalInventory?: number;
  onlineStoreUrl?: string | null;
  options?: Array<{ name: string; position: number; values: string[] }>;
  images?: { edges: Array<{ node: { url: string; altText?: string | null } }> };
  variants?: { edges: Array<{ node: ShopifyVariantNode }> };
}

const PRODUCTS_QUERY = /* GraphQL */ `
  query Products($cursor: String) {
    products(first: 50, after: $cursor) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          handle
          title
          descriptionHtml
          vendor
          productType
          status
          tags
          totalInventory
          onlineStoreUrl
          options {
            name
            position
            values
          }
          images(first: 10) {
            edges {
              node {
                url
                altText
              }
            }
          }
          variants(first: 100) {
            edges {
              node {
                id
                title
                sku
                barcode
                price
                compareAtPrice
                position
                inventoryQuantity
                inventoryPolicy
                availableForSale
                inventoryItem {
                  measurement {
                    weight {
                      value
                      unit
                    }
                  }
                }
                selectedOptions {
                  name
                  value
                }
                image {
                  url
                }
              }
            }
          }
        }
      }
    }
  }
`;

async function shopifyGraphql<T>(
  shop: string,
  accessToken: string,
  apiVersion: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const url = `https://${shop}/admin/api/${apiVersion}/graphql.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": accessToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables: variables ?? {} }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Shopify GraphQL HTTP ${res.status}: ${text || res.statusText}`);
  }
  const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (json.errors?.length) {
    throw new Error(`Shopify GraphQL: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  if (!json.data) throw new Error("Shopify GraphQL returned no data");
  return json.data;
}

function mapVariant(node: ShopifyVariantNode, onlineStoreUrl?: string | null): CanonicalVariant {
  return {
    buyUrl: node.availableForSale === false ? undefined : cartPermalink(onlineStoreUrl, node.id),
    externalId: node.id,
    sku: node.sku ?? undefined,
    barcode: node.barcode ?? undefined,
    title: node.title || "Default",
    selectedOptions: node.selectedOptions?.map((o) => ({ name: o.name, value: o.value })),
    position: node.position,
    price: node.price !== undefined ? parseFloat(node.price) : undefined,
    compareAtPrice:
      node.compareAtPrice !== undefined && node.compareAtPrice !== null
        ? parseFloat(node.compareAtPrice)
        : undefined,
    inventoryQuantity: node.inventoryQuantity ?? undefined,
    inventoryTracked: node.inventoryPolicy !== undefined && node.inventoryPolicy !== "deny",
    availability:
      node.availableForSale === false
        ? "out_of_stock"
        : node.inventoryQuantity !== undefined &&
            node.inventoryQuantity !== null &&
            node.inventoryQuantity <= 0
          ? "out_of_stock"
          : "in_stock",
    weightValue: node.inventoryItem?.measurement?.weight?.value ?? undefined,
    weightUnit: node.inventoryItem?.measurement?.weight?.unit ?? undefined,
    imageSrc: node.image?.url ?? undefined,
  };
}

function mapProduct(node: ShopifyProductNode): CanonicalProduct {
  const variants = (node.variants?.edges ?? []).map((e) => mapVariant(e.node, node.onlineStoreUrl));
  if (!variants.length) {
    // Defensive fallback — Shopify products always have at least one variant in
    // practice, but guard so the core's "variants required" contract holds.
    variants.push({
      externalId: `${node.id}::default`,
      title: "Default",
    });
  }

  return {
    externalId: node.id,
    // `source` is stamped by core from the authenticated plugin id — not set here.
    handle: node.handle,
    title: node.title,
    descriptionHtml: node.descriptionHtml ?? undefined,
    vendor: node.vendor ?? undefined,
    productType: node.productType ?? undefined,
    status:
      node.status === "ACTIVE"
        ? "active"
        : node.status === "DRAFT"
          ? "draft"
          : node.status === "ARCHIVED"
            ? "archived"
            : "active",
    tags: node.tags ?? [],
    options: node.options?.map((o) => ({ name: o.name, position: o.position, values: o.values })),
    images: (node.images?.edges ?? []).map((e, i) => ({
      src: e.node.url,
      alt: e.node.altText ?? undefined,
      position: i,
    })),
    sourceUrl: node.onlineStoreUrl ?? undefined,
    variants,
  };
}

async function bulkSync(
  shop: string,
  currentToken: () => string,
  apiVersion: string,
  productSource: HayProductSourceRuntimeAPI,
  logger: {
    info: (msg: string, ctx?: Record<string, unknown>) => void;
    error: (msg: string, ctx?: unknown) => void;
  },
): Promise<void> {
  let cursor: string | undefined;
  let total = 0;
  // Every product id Shopify returned; a failing page throws before the prune,
  // so a partial listing never deletes anything.
  const seen: string[] = [];

  do {
    const data = await shopifyGraphql<{
      products: {
        pageInfo: { hasNextPage: boolean; endCursor: string };
        edges: Array<{ node: ShopifyProductNode }>;
      };
    }>(shop, currentToken(), apiVersion, PRODUCTS_QUERY, { cursor });

    const batch = data.products.edges.map((e) => mapProduct(e.node));
    seen.push(...batch.map((p) => p.externalId));
    if (batch.length) {
      const result = await productSource.upsert(batch);
      total += result.upserted;
      if (result.errors > 0) {
        logger.info("Shopify batch had errors", { errors: result.errors });
      }
    }

    cursor = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : undefined;
  } while (cursor);

  // Products deleted in Shopify since the last sync leave the catalogue.
  const { removed } = await productSource.prune(seen);
  logger.info("Shopify bulk sync complete", { total, removed });
}

// ============================================================================
// App-data metafields — bridge to the hay.chat Shopify App Store app
// ============================================================================
//
// Managed mode only. The App Store app (hay-chat/hay-shopify-app) and this
// plugin share one Shopify app, so metafields written on the app installation
// are readable by the embedded app home (onboarding status) and by the theme
// app embed (`app.metafields.hay.*`), which renders the widget only when an
// organization id is present. Nothing here is visible to merchants or other apps.

const APP_METAFIELD_NAMESPACE = "hay";

async function getAppInstallationId(
  shop: string,
  accessToken: string,
  apiVersion: string,
): Promise<string> {
  const data = await shopifyGraphql<{ currentAppInstallation: { id: string } }>(
    shop,
    accessToken,
    apiVersion,
    `query { currentAppInstallation { id } }`,
  );
  return data.currentAppInstallation.id;
}

async function writeAppMetafields(
  shop: string,
  accessToken: string,
  apiVersion: string,
  values: Record<string, string>,
): Promise<void> {
  const ownerId = await getAppInstallationId(shop, accessToken, apiVersion);
  const metafields = Object.entries(values).map(([key, value]) => ({
    ownerId,
    namespace: APP_METAFIELD_NAMESPACE,
    key,
    type: "single_line_text_field",
    value,
  }));
  const data = await shopifyGraphql<{
    metafieldsSet: { userErrors: Array<{ field?: string[]; message: string }> };
  }>(
    shop,
    accessToken,
    apiVersion,
    `mutation SetHayMetafields($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }`,
    { metafields },
  );
  const errors = data.metafieldsSet.userErrors;
  if (errors.length) {
    throw new Error(`metafieldsSet: ${errors.map((e) => e.message).join("; ")}`);
  }
}

/** D6-13 "How to return" owner text → MCP env (unset = the agent hands off). */
function returnInstructionsEnv(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): Record<string, string> {
  const text = config.getOptional<string>("returnInstructions");
  return typeof text === "string" && text.trim() ? { RETURN_INSTRUCTIONS: text.trim() } : {};
}

/** D6-9 per-store stale-tracking thresholds → MCP env (the MCP falls back to 5/10). */
function staleTrackingEnv(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const domestic = config.getOptional<number | string>("staleTrackingDomesticDays");
  const international = config.getOptional<number | string>("staleTrackingInternationalDays");
  if (domestic !== undefined && domestic !== null && domestic !== "") {
    env.STALE_TRACKING_DOMESTIC_DAYS = String(domestic);
  }
  if (international !== undefined && international !== null && international !== "") {
    env.STALE_TRACKING_INTERNATIONAL_DAYS = String(international);
  }
  return env;
}

/**
 * D16 goodwill coupon cap → MCP env. Only set values are passed; the MCP
 * (@hay/plugin-sdk/coupon-policy) applies the defaults (on, 10%, fixed off, 30
 * days) and clamps bad values.
 */
function couponEnv(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const keys: Array<[string, string]> = [
    ["couponsEnabled", "SHOPIFY_COUPONS_ENABLED"],
    ["couponMaxPercent", "SHOPIFY_COUPON_MAX_PERCENT"],
    ["couponMaxAmount", "SHOPIFY_COUPON_MAX_AMOUNT"],
    ["couponMaxDays", "SHOPIFY_COUPON_MAX_DAYS"],
  ];
  for (const [key, name] of keys) {
    const value = config.getOptional<number | string | boolean>(key);
    if (value !== undefined && value !== null && value !== "") env[name] = String(value);
  }
  return env;
}

export default defineHayPlugin((globalCtx) => {
  /** Set by onStart for this org's worker: the shop client and the dispute reporter. */
  let disputes: {
    client: ShopifyClient;
    report: (dispute: CanonicalDispute) => Promise<{ created: boolean }>;
  } | null = null;
  /** Set by onStart: this org's shop domain (compliance webhooks for another shop are ignored). */
  let connectedShop: string | undefined;

  return {
    name: "Shopify",

    onInitialize(ctx) {
      globalCtx.logger.info("Initializing Shopify plugin");

      ctx.register.config({
        authMode: {
          type: "string",
          label: "Connection mode",
          description:
            "Managed: connect in one click via hay.chat's Shopify app. " +
            "Self-hosted: use your own Shopify app's Client ID and secret.",
          options: [
            { label: "Managed (recommended)", value: "oauth" },
            { label: "Self-hosted (own app)", value: "self_hosted" },
          ],
          default: "oauth",
          required: true,
          advanced: true,
        },
        shopDomain: {
          type: "string",
          label: "Store domain",
          description: "Your myshopify.com domain, e.g. mystore.myshopify.com (without https://).",
          placeholder: "mystore.myshopify.com",
          required: true,
        },
        clientId: {
          type: "string",
          label: "Client ID",
          description:
            "Self-hosted mode only. Your Shopify app's Client ID. " +
            "Managed mode resolves this from server configuration.",
          required: false,
          env: "SHOPIFY_OAUTH_CLIENT_ID",
          showWhen: { field: "authMode", equals: "self_hosted" },
        },
        clientSecret: {
          type: "string",
          label: "Client secret",
          description: "Self-hosted mode only. Your Shopify app's Client secret.",
          required: false,
          encrypted: true,
          env: "SHOPIFY_OAUTH_CLIENT_SECRET",
          showWhen: { field: "authMode", equals: "self_hosted" },
        },
        apiVersion: {
          type: "string",
          label: "Admin API version",
          description: "Shopify Admin API version to use.",
          default: "2026-04",
          advanced: true,
        },
        couponsEnabled: {
          type: "boolean",
          label: "Allow goodwill coupons",
          description:
            "Let the agent create single-use apology discount codes, only usable by that customer, " +
            "within the caps below. A coupon above the cap waits for a team member to approve it.",
          default: true,
        },
        couponMaxPercent: {
          type: "number",
          label: "Coupon cap: maximum percentage",
          description:
            "Largest percentage discount the agent may give (0 turns percentage coupons off).",
          default: 10,
        },
        couponMaxAmount: {
          type: "number",
          label: "Coupon cap: maximum fixed amount",
          description:
            "Largest fixed discount in your shop currency (0 or empty turns fixed-amount coupons off).",
          default: 0,
        },
        couponMaxDays: {
          type: "number",
          label: "Coupon validity (days)",
          description: "Codes the agent creates expire after at most this many days.",
          default: 30,
        },
        staleTrackingDomesticDays: {
          type: "number",
          label: "Stale tracking: domestic (days)",
          description:
            "Treat a domestic shipment as stuck when its tracking has not moved for more than " +
            "this many days.",
          default: 5,
        },
        staleTrackingInternationalDays: {
          type: "number",
          label: "Stale tracking: international (days)",
          description:
            "Treat an international shipment as stuck when its tracking has not moved for more " +
            "than this many days.",
          default: 10,
        },
        returnInstructions: {
          type: "string",
          label: "How to return",
          description:
            "Your return process, in your words: where to send items, any link or form, and " +
            "deadlines. Hay.chat relays it as written when a customer asks how to return " +
            "something. Leave empty and Hay.chat hands those questions to your team.",
        },
      });

      // Managed: one-click OAuth. Hay Core substitutes {shop} from shopDomain and
      // resolves client id/secret from the SHOPIFY_OAUTH_CLIENT_* server env vars.
      ctx.register.auth.oauth2({
        id: "shopify-oauth",
        label: "Connect with Shopify",
        authorizationUrl: "https://{shop}/admin/oauth/authorize",
        tokenUrl: "https://{shop}/admin/oauth/access_token",
        scopes: [
          "read_orders",
          // Without it Shopify only returns orders from the last 60 days (approved
          // for the Hay.chat app; also in the hay-shopify-app toml since 2026-10-29).
          "read_all_orders",
          "write_orders",
          "read_customers",
          "write_customers",
          "read_products",
          "read_inventory",
          "read_fulfillments",
          // Returns tools (mcp/tools/returns.js). Added after initial release: stores
          // connected before this change must reconnect to grant the new scopes.
          "read_returns",
          "write_returns",
          // Goodwill coupon (mcp/tools/coupons.js, D16-4). Stores connected before this
          // change must reconnect to grant it; until then the tool fails with PERMISSION.
          "write_discounts",
          // Re-consent bundle (Wave 2): every scope below ships in ONE manifest change so
          // merchants re-approve Hay.chat once. Until a store re-approves, the tools that
          // need them fail with SCOPE_MISSING ("the store needs to re-approve Hay.chat").
          // Size swap before dispatch (shopify_swap_order_item, D6-10).
          "write_order_edits",
          // Chargeback intake + evidence draft (D2-8, src/disputes.ts). Shopify Payments
          // stores only. read_shopify_payments_disputes is in the hay-shopify-app toml
          // (2026-10-29). The two evidence scopes are protected and Shopify only grants
          // them to dispute-management apps, so they are not in the toml and Shopify drops
          // them here; the evidence attach then returns SCOPE_MISSING. Intake still works.
          "read_shopify_payments_disputes",
          "read_shopify_payments_dispute_evidences",
          "write_shopify_payments_dispute_evidences",
        ],
        clientId: ctx.config.field("clientId"),
        clientSecret: ctx.config.field("clientSecret"),
        // Managed mode only: Core applies it when the client id comes from server env.
        clientAssertion: {
          privateKeyEnv: "SHOPIFY_APP_PRIVATE_KEY",
          // No non-expiring offline token is issued at connect.
          codeExchangeParams: { expiring: "1" },
          // Stores connected earlier: their token must work on the configured shop.
          existingTokenCheck: {
            url: "https://{shop}/admin/oauth/access_scopes.json",
            header: "X-Shopify-Access-Token",
          },
        },
      });

      // Self-hosted: client-credentials path. Validating the secret runs the grant.
      ctx.register.auth.apiKey({
        id: "shopify-credentials",
        label: "Self-hosted app credentials",
        configField: "clientSecret",
      });

      // HAY-221: refresh the 24h self-hosted token every 20h (no-op in managed mode).
      ctx.register.cron({
        name: "refresh_shopify_token",
        schedule: "0 */20 * * *",
        handler: refreshTokenHandler,
        retryPolicy: { maxRetries: 3, backoff: "exponential" },
      });

      // Mandatory compliance webhooks (./compliance.ts) arrive at the shared
      // /v1/plugins/<id>/webhook with no org id. Core verifies the base64 HMAC
      // and routes by shop_domain (registered as a routing key on connect).
      ctx.register.webhookRouting({
        signature: {
          header: "x-shopify-hmac-sha256",
          format: "sha256-hmac-base64",
          secretEnv: "SHOPIFY_OAUTH_CLIENT_SECRET",
        },
        routeKeyPath: { itemsPath: ".", keyPath: "shop_domain" },
      });

      // Disputes (D2-8). A webhook body is a hint only: the dispute is re-read with
      // the shop's own token before anything is reported.
      ctx.register.route("POST", "/webhook", { public: true }, async (req, res) => {
        const topic = complianceTopic(req.headers);
        if (topic) {
          await handleComplianceWebhook(topic, req, res, {
            shopDomain: () => connectedShop,
            revokeConnection: async (reason) => {
              await pluginApiMutation("connection.revoke", { reason });
            },
            requestPrivacy: async (action, subject) =>
              (await pluginApiMutation(
                action === "erase" ? "privacy.eraseCustomer" : "privacy.exportCustomer",
                { ...subject },
              )) as { matched: number; undeliverable?: number },
            logger: globalCtx.logger,
          });
          return;
        }
        const id = disputeIdFromWebhook(req.body);
        if (!id || !disputes) {
          res.status(200).json({ received: true, handled: false });
          return;
        }
        try {
          const dispute = await fetchDispute(disputes.client, id);
          if (dispute) await disputes.report(toCanonical(disputes.client.shop, dispute));
          res.status(200).json({ received: true, handled: Boolean(dispute) });
        } catch (error) {
          globalCtx.logger.error("Shopify dispute webhook failed", { error: String(error) });
          // 5xx makes Shopify retry; reporting is idempotent.
          res.status(500).json({ error: "dispute intake failed" });
        }
      });

      // Core-only (the public proxy blocks /disputes/*): attach the pack, never submit.
      ctx.register.route("POST", DISPUTE_EVIDENCE_ROUTE, async (req, res) => {
        if (!disputes) {
          res
            .status(200)
            .json({ ok: false, code: "NOT_CONNECTED", message: "Shopify is not connected" });
          return;
        }
        const result = await attachEvidence(
          disputes.client,
          req.body as DisputeEvidenceRequest,
          DISPUTE_EVIDENCE_FILE_PREFIX,
        );
        res.status(200).json(result);
      });

      // Catch disputes a missed or unregistered webhook did not deliver.
      ctx.register.cron({
        name: "sync_disputes",
        schedule: "30 */6 * * *",
        handler: async (cronCtx) => {
          if (!disputes) return;
          const count = await syncRecentDisputes(disputes.client, disputes.report);
          cronCtx.logger.info("Shopify disputes synced", { count });
        },
      });

      globalCtx.logger.info("Shopify plugin config, auth, dispute routes and cron registered");
    },

    /** OAuth connect: the shop domain is the compliance-webhook routing key. */
    async onConnected(ctx) {
      const shopRaw = ctx.config.getOptional<string>("shopDomain");
      if (!shopRaw) {
        ctx.logger.warn("Shopify connect: no shop domain; compliance webhooks cannot be routed");
        return { routingKeys: [] };
      }
      // Shopify sends shop_domain in lowercase.
      return { routingKeys: [normalizeShopDomain(shopRaw).toLowerCase()] };
    },

    async onValidateAuth(ctx) {
      const mode = getAuthMode(ctx);
      ctx.logger.info("Validating Shopify credentials", { authMode: mode });

      const shopDomain = ctx.config.getOptional<string>("shopDomain");
      if (!shopDomain) {
        throw new Error("Store domain is required");
      }

      if (mode === "oauth") {
        // Managed: the OAuth flow proves credentials. Here we only require the
        // store domain so Hay can build the per-shop authorize URL.
        return true;
      }

      // Self-hosted: actually run the grant to prove the Client ID/secret work.
      const creds = readSelfHostedCredentials(ctx);
      if (!creds) {
        throw new Error("Self-hosted mode requires Store domain, Client ID and Client secret");
      }
      try {
        await clientCredentialsGrant(creds.shopDomain, creds.clientId, creds.clientSecret);
        ctx.logger.info("Shopify self-hosted credentials validated");
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.logger.error("Failed to validate Shopify credentials", { error: message });
        throw new Error(`Could not authenticate with Shopify: ${message}`);
      }
    },

    async onStart(ctx) {
      const mode = getAuthMode(ctx);
      ctx.logger.info("Starting Shopify plugin for org", { orgId: ctx.org.id, authMode: mode });

      const shopRaw = ctx.config.getOptional<string>("shopDomain");
      if (!shopRaw) {
        ctx.logger.info("Shopify: no store domain configured yet — MCP not started.");
        return;
      }
      const shop = normalizeShopDomain(shopRaw);
      connectedShop = shop.toLowerCase();
      const apiVersion = ctx.config.getOptional<string>("apiVersion") || "2026-04";

      let accessToken: string | undefined;

      if (mode === "oauth") {
        // Managed: Core obtains the access token (and replaces it before it
        // expires) and stores it in authState. Core merges the DECRYPTED credentials into config, so
        // read the token via config — `ctx.auth.get()` returns the still-encrypted
        // credentials in the worker, and its methodId is Core's "${pluginId}-oauth"
        // convention rather than this plugin's registered method id.
        accessToken = ctx.config.getOptional<string>("accessToken");
        if (!accessToken) {
          ctx.logger.info(
            "Shopify managed mode: not connected yet (no access token). " +
              "Click Connect in the plugin settings. MCP not started.",
          );
          return;
        }
      } else {
        // Self-hosted: an OAuth connect with the merchant's own app stores an
        // offline token in authState (which Core merges into config) — and that
        // connect clobbers the stored clientSecret, so prefer the token while it
        // is valid. Fall back to the client-credentials grant for secret-only
        // setups, and for an expired token (e.g. left over from managed mode).
        accessToken = unexpiredToken(ctx);
        if (!accessToken) {
          const creds = readSelfHostedCredentials(ctx);
          if (!creds) {
            ctx.logger.info(
              "Shopify self-hosted: no access token and credentials missing — MCP not started.",
            );
            return;
          }
          try {
            const token = await clientCredentialsGrant(
              creds.shopDomain,
              creds.clientId,
              creds.clientSecret,
            );
            accessToken = token.accessToken;
          } catch (error) {
            ctx.logger.error("Failed to obtain Shopify access token on start", error);
            return; // Stay installed but degraded; the cron will retry.
          }
        }
      }

      if (mode === "oauth") {
        // Tell the App Store app + theme embed which Hay org this store belongs to.
        // Idempotent and non-blocking: the MCP server must start even if this fails.
        const serverUrl = process.env.HAY_PUBLIC_URL || "";
        void writeAppMetafields(shop, accessToken, apiVersion, {
          mode: "managed",
          organization_id: ctx.org.id,
          server_url: serverUrl,
        })
          .then(() => ctx.logger.info("Shopify app metafields written", { serverUrl }))
          .catch((err) => ctx.logger.error("Failed to write Shopify app metafields", err));
      }

      // A stored token is replaced under a running worker; one granted just above is not.
      const startToken = accessToken;
      const fromStore = ctx.config.getOptional<string>("accessToken") === startToken;
      const currentToken = () =>
        (fromStore && ctx.config.getOptional<string>("accessToken")) || startToken;

      try {
        await ctx.mcp.startLocalStdio({
          id: "shopify-mcp",
          command: "node",
          args: ["index.js"],
          cwd: "./mcp",
          // Read before every call: Core (managed) or the cron (self-hosted)
          // replaces the stored token while the worker runs.
          env: () => ({
            SHOPIFY_SHOP: shop,
            SHOPIFY_ACCESS_TOKEN: currentToken(),
            SHOPIFY_API_VERSION: apiVersion,
            ...staleTrackingEnv(ctx.config),
            ...returnInstructionsEnv(ctx.config),
            ...couponEnv(ctx.config),
          }),
        });
        ctx.logger.info("Shopify MCP server started successfully");
      } catch (error) {
        ctx.logger.error("Failed to start Shopify MCP server", error);
        throw error;
      }

      // Disputes capability (D2-8): webhook subscriptions + a sync of recent disputes.
      if (ctx.disputes) {
        const client = createShopifyClient(shop, currentToken, apiVersion);
        const reporter = ctx.disputes;
        disputes = { client, report: (dispute) => reporter.report(dispute) };
        void startDisputeIntake(client, disputes.report, ctx.org.id, ctx.logger);
      }

      // Products capability: mirror the catalog into core for `recommend_products`.
      // Injected only when the manifest declares `products` and core supplied the
      // plugin-api credentials. Runs in the background so it never blocks startup;
      // core's product-source coordinator re-invokes onStart on its schedule.
      if (ctx.productSource) {
        const productSource = ctx.productSource;
        void bulkSync(shop, currentToken, apiVersion, productSource, {
          info: (msg, c) => ctx.logger.info(msg, c),
          error: (msg, c) => ctx.logger.error(msg, c as Record<string, unknown> | undefined),
        }).catch((err) => ctx.logger.error("Shopify catalog sync failed", err));
      } else {
        ctx.logger.info(
          "Shopify: productSource runtime not available — skipping catalog sync " +
            "(capability not negotiated or plugin-api credentials missing).",
        );
      }
    },

    async onConfigUpdate(ctx) {
      // The platform restarts the stdio MCP server with fresh env after this hook.
      ctx.logger.info("Shopify plugin config updated");
    },

    async onDisable(ctx) {
      // NB: the runner also invokes this on every worker shutdown/restart (e.g.
      // right after an OAuth callback), so it must NOT clear the app metafields —
      // the storefront widget stays valid regardless of the tools connection, and
      // the merchant detaches it from the Shopify app's Disconnect button.
      ctx.logger.info("Shopify plugin disabled for org", { orgId: ctx.org.id });
    },
  };
});

/**
 * Subscribe the dispute topics (when the API is public) and sync recent disputes.
 * Best effort: a store without Shopify Payments or without the dispute scopes just
 * logs and moves on.
 */
async function startDisputeIntake(
  client: ShopifyClient,
  report: (dispute: CanonicalDispute) => Promise<unknown>,
  orgId: string,
  logger: { info: (m: string, c?: any) => void; warn: (m: string, c?: any) => void },
): Promise<void> {
  const url = webhookUrl(process.env.HAY_PUBLIC_URL, process.env.HAY_PLUGIN_ID ?? "", orgId);
  if (url) {
    try {
      const created = await ensureWebhooks(client, url);
      logger.info("Shopify dispute webhooks ready", { created });
    } catch (error) {
      logger.warn("Could not subscribe Shopify dispute webhooks; relying on sync", {
        error: String(error),
      });
    }
  } else {
    logger.info("Shopify dispute webhooks skipped: the API URL is not public https");
  }
  try {
    const count = await syncRecentDisputes(client, report);
    logger.info("Shopify disputes synced", { count });
  } catch (error) {
    logger.warn("Shopify dispute sync failed", { error: String(error) });
  }
}

/**
 * Cron handler (self-hosted only): mint a fresh 24h access token via the client
 * credentials grant and persist it. Managed mode is a no-op: Core renews those
 * tokens itself.
 */
async function refreshTokenHandler(ctx: HayCronContext): Promise<void> {
  const mode =
    ctx.config.getOptional<AuthMode>("authMode") === "self_hosted" ? "self_hosted" : "oauth";
  if (mode === "oauth") {
    ctx.logger.info("Shopify managed mode — Core renews the token, skipping refresh");
    return;
  }

  ctx.logger.info("Refreshing Shopify access token (self-hosted)");

  const shopDomain = ctx.config.getOptional<string>("shopDomain");
  const clientId = ctx.config.getOptional<string>("clientId");
  const clientSecret = ctx.config.getOptional<string>("clientSecret");

  if (!shopDomain || !clientId || !clientSecret) {
    ctx.logger.warn("Shopify credentials missing — skipping token refresh");
    return;
  }

  const token = await clientCredentialsGrant(shopDomain, clientId, clientSecret);

  ctx.auth.update(
    { accessToken: token.accessToken, expiresAt: token.expiresAt },
    "shopify-credentials",
  );

  ctx.logger.info("Shopify access token refreshed", { expiresAt: token.expiresAt });
}
