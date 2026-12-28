/**
 * Nuvemshop / Tiendanube Plugin — LatAm e-commerce integration + catalog sync.
 *
 * Nuvemshop (Brazil) and Tiendanube (Spanish-speaking LatAm) are the same
 * platform and the same API; only the domains differ. Two connection modes
 * (`authMode`, see ./connection.ts):
 *
 * - `oauth` (default when the server sets NUVEMSHOP_OAUTH_CLIENT_ID): the
 *   Hay.chat partner app. The authorize URL embeds the app id
 *   (`/apps/{client_id}/authorize`, scopes fixed at app registration), the
 *   code exchange is JSON, and the token response's `user_id` is the store id.
 *   `onConnected` saves it as `storeId` and returns it as the routing key for
 *   the LGPD webhooks (./lgpd.ts).
 * - `token`: a store-scoped "custom app" token (admin → Aplicativos a medida /
 *   Aplicaciones a medida) pasted with the store ID.
 *
 * Neither token expires (they end on uninstall or re-issue), so there is no
 * refresh cron.
 *
 * The MCP server (./mcp) only ever sees NUVEMSHOP_STORE_ID, NUVEMSHOP_ACCESS_TOKEN,
 * NUVEMSHOP_API_VERSION, NUVEMSHOP_MAIN_LANGUAGE and the coupon cap
 * (NUVEMSHOP_COUPONS_ENABLED, NUVEMSHOP_COUPON_MAX_PERCENT,
 * NUVEMSHOP_COUPON_MAX_AMOUNT, NUVEMSHOP_COUPON_MAX_DAYS). The cap is enforced
 * inside the coupon tool, not in the prompt.
 *
 * When the `products` capability is enabled, `onStart` also runs a background
 * bulk catalog sync — paging REST /products and pushing CanonicalProduct
 * batches to core via `ctx.productSource.upsert(...)`.
 *
 * @see https://tiendanube.github.io/api-documentation/authentication
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { variantPricing } from "./pricing.js";
import {
  getAuthMode,
  readCredentials,
  tokenStoreId,
  type NuvemshopCredentials,
} from "./connection.js";
import { handleLgpdWebhook } from "./lgpd.js";
import { ensureUninstallWebhook, uninstallWebhookUrl } from "./uninstall-webhook.js";
import { pluginApiMutation } from "./plugin-api.js";
import {
  parseScriptId,
  storeHostnames,
  syncStorefrontWidget,
  widgetParams,
  type ScriptsApi,
} from "./storefront-widget.js";
import type {
  CanonicalProduct,
  CanonicalVariant,
  HayProductSourceRuntimeAPI,
} from "@hay/plugin-sdk";

// api.tiendanube.com and api.nuvemshop.com.br are interchangeable twins; either
// host serves any store regardless of country.
const API_HOST = "https://api.nuvemshop.com.br";
const DEFAULT_API_VERSION = "2025-03";
// Goodwill coupon cap defaults (Roger, D16): on, 10% max, fixed amounts off until
// the merchant sets one (stores price in BRL, ARS, MXN… so no universal number).
const DEFAULT_COUPON_MAX_PERCENT = 10;
const DEFAULT_COUPON_MAX_DAYS = 30;
// Mandatory on every request (400 without it): the app's name and a contact
// address, which the app-store review checks for.
const USER_AGENT = "Hay.chat (support@hay.chat)";
const PLUGIN_ID = "hay-plugin-nuvemshop";

/** A Nuvemshop i18n field: {"es": "...", "pt": "...", "en": "..."} or a plain string. */
type I18nField = string | Record<string, string> | null | undefined;

/** Pick one language from an i18n object field (falls back through common languages). */
function pickLang(field: I18nField, lang: string): string | undefined {
  if (field === null || field === undefined) return undefined;
  if (typeof field === "string") return field;
  const candidates = [lang, "pt", "es", "en", ...Object.keys(field)];
  for (const key of candidates) {
    const value = field[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

// Partner-app OAuth (Hay.chat app registered in the Nuvemshop partner portal).
// No scope parameter: scopes are fixed on the app. The Brazilian and
// Spanish-speaking hosts are interchangeable for authorize; the token endpoint
// is the documented one.
const OAUTH_AUTHORIZE_URL = "https://www.nuvemshop.com.br/apps/{client_id}/authorize";
const OAUTH_TOKEN_URL = "https://www.tiendanube.com/apps/authorize/token";

/**
 * Minimal REST helper for the entry (validation + catalog sync). The MCP server
 * has its own richer client with retries; here failures surface to the caller.
 * Note the nonstandard auth header: `Authentication: bearer <token>` (lowercase
 * "bearer") — the standard `Authorization` header is rejected with a 401.
 */
class NuvemshopHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** X-Rate-Limit-Reset (milliseconds until the leaky bucket drains), when sent. */
    readonly rateLimitResetMs?: number,
  ) {
    super(message);
  }
}

async function nuvemshopFetch<T>(
  creds: NuvemshopCredentials,
  apiVersion: string,
  path: string,
  /** A JSON body makes this a POST unless `method` says otherwise. */
  body?: unknown,
  method: "GET" | "POST" | "PUT" | "DELETE" = body === undefined ? "GET" : "POST",
): Promise<T> {
  const url = `${API_HOST}/${apiVersion}/${creds.storeId}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authentication: `bearer ${creds.accessToken}`,
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const reset = Number(res.headers.get("x-rate-limit-reset"));
    throw new NuvemshopHttpError(
      `Nuvemshop ${method} ${path} failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
      res.status,
      Number.isFinite(reset) && reset > 0 ? reset : undefined,
    );
  }
  return (await res.json()) as T;
}

function scriptsApi(creds: NuvemshopCredentials, apiVersion: string): ScriptsApi {
  return {
    get: (path) => nuvemshopFetch(creds, apiVersion, path),
    post: (path, body) => nuvemshopFetch(creds, apiVersion, path, body),
    put: (path, body) => nuvemshopFetch(creds, apiVersion, path, body, "PUT"),
    delete: (path) => nuvemshopFetch(creds, apiVersion, path, undefined, "DELETE"),
  };
}

/** Coupon cap → MCP env. Invalid or negative numbers fall back to the safe defaults. */
function couponEnv(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): Record<string, string> {
  const enabled = config.getOptional<boolean | string>("couponsEnabled");
  const nonNegative = (key: string, fallback: number): string => {
    const n = Number(config.getOptional<number | string>(key));
    return String(Number.isFinite(n) && n >= 0 ? n : fallback);
  };
  return {
    NUVEMSHOP_COUPONS_ENABLED: String(
      enabled === undefined ? true : enabled !== false && enabled !== "false",
    ),
    NUVEMSHOP_COUPON_MAX_PERCENT: nonNegative("couponMaxPercent", DEFAULT_COUPON_MAX_PERCENT),
    NUVEMSHOP_COUPON_MAX_AMOUNT: nonNegative("couponMaxAmount", 0),
    NUVEMSHOP_COUPON_MAX_DAYS: nonNegative("couponMaxDays", DEFAULT_COUPON_MAX_DAYS),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retrying GET for the catalog sync: the leaky bucket (~2 req/s, burst 40) is
 * shared with live MCP tool traffic on the same token, so 429s mid-sync are
 * routine — without retries one throttle would abort the sync and leave a
 * silently partial catalog. GETs are safe to replay.
 */
async function nuvemshopFetchWithRetry<T>(
  creds: NuvemshopCredentials,
  apiVersion: string,
  path: string,
): Promise<T> {
  const maxAttempts = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await nuvemshopFetch<T>(creds, apiVersion, path);
    } catch (error) {
      const retryable =
        error instanceof NuvemshopHttpError && (error.status === 429 || error.status >= 500);
      if (!retryable || attempt >= maxAttempts) throw error;
      const wait =
        error.status === 429 && error.rateLimitResetMs !== undefined
          ? Math.min(error.rateLimitResetMs, 20_000)
          : attempt * 1_000;
      await sleep(wait);
    }
  }
}

interface NuvemshopStore {
  id: number;
  name?: Record<string, string>;
  main_language?: string;
  main_currency?: string;
  url_with_protocol?: string;
  original_domain?: string;
  domains?: string[];
}

// ============================================================================
// Catalog sync (products capability) — REST /products → CanonicalProduct
// ============================================================================

interface NuvemshopInventoryLevel {
  location_id?: string;
  stock: number | null;
}

interface NuvemshopVariant {
  id: number;
  image_id?: number | null;
  price?: string | null;
  promotional_price?: string | null;
  stock_management?: boolean;
  /** Legacy (v1) per-variant stock; null = unlimited. */
  stock?: number | null;
  /** 2025-03 multi-inventory replacement for `stock`. */
  inventory_levels?: NuvemshopInventoryLevel[];
  sku?: string | null;
  barcode?: string | null;
  values?: I18nField[];
  weight?: string | null;
  position?: number;
}

interface NuvemshopImage {
  id: number;
  src: string;
  position?: number;
  alt?: I18nField;
}

interface NuvemshopCategoryRef {
  id: number;
  name?: I18nField;
  handle?: I18nField;
}

interface NuvemshopProduct {
  id: number;
  name: I18nField;
  description?: I18nField;
  handle?: I18nField;
  attributes?: I18nField[];
  published?: boolean;
  brand?: string | null;
  tags?: string | null;
  canonical_url?: string | null;
  /** Docs say "category ids" but real payloads embed full objects — tolerate both. */
  categories?: Array<NuvemshopCategoryRef | number>;
  images?: NuvemshopImage[];
  variants?: NuvemshopVariant[];
}

/** Total stock across inventory levels; null/undefined stock means untracked/unlimited. */
function variantStock(variant: NuvemshopVariant): number | undefined {
  if (variant.stock !== undefined && variant.stock !== null) return variant.stock;
  if (Array.isArray(variant.inventory_levels) && variant.inventory_levels.length > 0) {
    let total = 0;
    for (const level of variant.inventory_levels) {
      if (level.stock === null) return undefined; // any unlimited location → unlimited
      total += level.stock;
    }
    return total;
  }
  return undefined;
}

function mapVariant(
  product: NuvemshopProduct,
  variant: NuvemshopVariant,
  index: number,
  lang: string,
  currency: string | undefined,
): CanonicalVariant {
  const optionNames = (product.attributes ?? []).map(
    (attr, i) => pickLang(attr, lang) ?? `Option ${i + 1}`,
  );
  const values = (variant.values ?? [])
    .map((value) => pickLang(value, lang))
    .filter((value): value is string => Boolean(value));
  const title = values.length ? values.join(" / ") : "Default";

  const pricing = variantPricing(variant.price, variant.promotional_price);

  const stock = variantStock(variant);
  const tracked = variant.stock_management === true;

  const image = variant.image_id
    ? product.images?.find((img) => img.id === variant.image_id)
    : undefined;

  return {
    externalId: String(variant.id),
    sku: variant.sku ?? undefined,
    barcode: variant.barcode ?? undefined,
    title,
    selectedOptions: values.length
      ? values.map((value, i) => ({ name: optionNames[i] ?? `Option ${i + 1}`, value }))
      : undefined,
    position: variant.position ?? index + 1,
    price: pricing.price,
    compareAtPrice: pricing.compareAtPrice,
    currency,
    inventoryQuantity: stock,
    inventoryTracked: tracked,
    availability: tracked && stock !== undefined && stock <= 0 ? "out_of_stock" : "in_stock",
    weightValue: variant.weight ? parseFloat(variant.weight) : undefined,
    weightUnit: variant.weight ? "kg" : undefined,
    imageSrc: image?.src,
  };
}

function mapProduct(
  product: NuvemshopProduct,
  lang: string,
  currency: string | undefined,
): CanonicalProduct {
  const variants = (product.variants ?? []).map((variant, i) =>
    mapVariant(product, variant, i, lang, currency),
  );
  if (!variants.length) {
    // Defensive — core's "variants required" contract must hold.
    variants.push({ externalId: `${product.id}::default`, title: "Default" });
  }

  const categories = (product.categories ?? [])
    .filter((category): category is NuvemshopCategoryRef => typeof category === "object")
    .map((category) => ({
      externalId: String(category.id),
      name: pickLang(category.name, lang) ?? String(category.id),
      slug: pickLang(category.handle, lang),
    }));

  const optionNames = (product.attributes ?? []).map(
    (attr, i) => pickLang(attr, lang) ?? `Option ${i + 1}`,
  );
  const options = optionNames.map((name, i) => ({
    name,
    position: i + 1,
    values: [
      ...new Set(
        (product.variants ?? [])
          .map((variant) => pickLang(variant.values?.[i], lang))
          .filter((value): value is string => Boolean(value)),
      ),
    ],
  }));

  return {
    externalId: String(product.id),
    // `source` is stamped by core from the authenticated plugin id — not set here.
    handle: pickLang(product.handle, lang) ?? String(product.id),
    title: pickLang(product.name, lang) ?? String(product.id),
    descriptionHtml: pickLang(product.description, lang),
    vendor: product.brand ?? undefined,
    status: product.published === false ? "draft" : "active",
    tags: product.tags
      ? product.tags
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [],
    categories: categories.length ? categories : undefined,
    options: options.length ? options : undefined,
    images: (product.images ?? []).map((img, i) => ({
      src: img.src,
      alt: pickLang(img.alt, lang),
      position: img.position ?? i,
    })),
    currency,
    sourceUrl: product.canonical_url ?? undefined,
    variants,
  };
}

async function bulkSync(
  creds: NuvemshopCredentials,
  apiVersion: string,
  lang: string,
  currency: string | undefined,
  productSource: HayProductSourceRuntimeAPI,
  logger: {
    info: (msg: string, ctx?: Record<string, unknown>) => void;
    error: (msg: string, ctx?: unknown) => void;
  },
): Promise<void> {
  const perPage = 200; // API max
  let page = 1;
  let total = 0;
  // Every product id Nuvemshop returned; a failing page throws before the
  // prune, so a partial listing never deletes anything.
  const seen: string[] = [];

  for (;;) {
    let batch: NuvemshopProduct[];
    try {
      batch = await nuvemshopFetchWithRetry<NuvemshopProduct[]>(
        creds,
        apiVersion,
        `/products?per_page=${perPage}&page=${page}`,
      );
    } catch (error) {
      // Past the last page Nuvemshop 404s ("Last page is N") instead of
      // returning an empty array — treat that as end-of-catalog.
      if (page > 1 && error instanceof NuvemshopHttpError && error.status === 404) break;
      throw error;
    }
    if (!batch.length) break;

    const products = batch.map((product) => mapProduct(product, lang, currency));
    seen.push(...products.map((p) => p.externalId));
    const result = await productSource.upsert(products);
    total += result.upserted;
    if (result.errors > 0) {
      logger.info("Nuvemshop batch had errors", { errors: result.errors, page });
    }

    if (batch.length < perPage) break;
    page += 1;
  }

  // Products deleted in Nuvemshop since the last sync leave the catalogue.
  const { removed } = await productSource.prune(seen);
  logger.info("Nuvemshop bulk sync complete", { total, removed });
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

export default defineHayPlugin((globalCtx) => {
  /** This org's connected store id, set by onStart (read by the LGPD webhook). */
  let connectedStoreId: string | undefined;
  let connected: { creds: NuvemshopCredentials; apiVersion: string } | undefined;
  /** Set by onStart when this org's store can carry the storefront widget. */
  let widgetScriptId: number | undefined;

  return {
    name: "Nuvemshop",

    onInitialize(ctx) {
      globalCtx.logger.info("Initializing Nuvemshop plugin");

      ctx.register.config({
        authMode: {
          type: "string",
          label: "Connection mode",
          advanced: true,
          description:
            "Connect with Nuvemshop: approve Hay.chat in your store in one click. " +
            "Custom app token: paste a token from a custom app you created.",
          options: [
            { label: "Connect with Nuvemshop (recommended)", value: "oauth" },
            { label: "Custom app token", value: "token" },
          ],
        },
        clientId: {
          type: "string",
          label: "OAuth client ID",
          description: "Set by the Hay.chat server (NUVEMSHOP_OAUTH_CLIENT_ID). Leave empty.",
          required: false,
          env: "NUVEMSHOP_OAUTH_CLIENT_ID",
          showWhen: { field: "authMode", equals: "oauth" },
        },
        clientSecret: {
          type: "string",
          label: "OAuth client secret",
          description: "Set by the Hay.chat server (NUVEMSHOP_OAUTH_CLIENT_SECRET). Leave empty.",
          required: false,
          encrypted: true,
          serverOnly: true,
          env: "NUVEMSHOP_OAUTH_CLIENT_SECRET",
          showWhen: { field: "authMode", equals: "oauth" },
        },
        widgetScriptId: {
          type: "string",
          label: "Storefront script ID",
          description: "Set by the Hay.chat server (NUVEMSHOP_WIDGET_SCRIPT_ID). Leave empty.",
          required: false,
          env: "NUVEMSHOP_WIDGET_SCRIPT_ID",
          showWhen: { field: "authMode", equals: "oauth" },
        },
        storefrontWidget: {
          type: "boolean",
          label: "Show the chat on my store",
          description:
            "Adds the Hay.chat widget to your storefront, with no code to paste. Turn it off " +
            "to remove it.",
          default: true,
        },
        storeId: {
          type: "string",
          label: "Store ID",
          description:
            "Your numeric store ID. Shown when creating the custom app; it is the " +
            "user_id of your store.",
          placeholder: "123456",
          // Required in token mode only; onValidateAuth enforces it there.
          required: false,
          showWhen: { field: "authMode", equals: "token" },
        },
        accessToken: {
          type: "string",
          label: "Access token",
          description:
            "Access token from a custom app (admin → Aplicativos a medida / " +
            "Aplicaciones a medida). Grant it read/write orders, fulfillment orders, " +
            "customers and coupons, and read products. Shown only once at creation.",
          required: false,
          encrypted: true,
          showWhen: { field: "authMode", equals: "token" },
        },
        apiVersion: {
          type: "string",
          label: "API version",
          description: "Nuvemshop API version to use.",
          default: DEFAULT_API_VERSION,
          advanced: true,
        },
        couponsEnabled: {
          type: "boolean",
          label: "Allow goodwill coupons",
          description:
            "Let the agent create single-use apology coupons within the caps below. " +
            "A coupon above the cap waits for a team member to approve it. Each order gets at most one coupon.",
          default: true,
        },
        couponMaxPercent: {
          type: "number",
          label: "Coupon cap: maximum percentage",
          description:
            "Largest percentage discount the agent may give (0 turns percentage coupons off).",
          default: DEFAULT_COUPON_MAX_PERCENT,
        },
        couponMaxAmount: {
          type: "number",
          label: "Coupon cap: maximum fixed amount",
          description:
            "Largest fixed discount in your store currency (0 or empty turns fixed-amount coupons off).",
          default: 0,
        },
        couponMaxDays: {
          type: "number",
          label: "Coupon validity (days)",
          description: "Coupons the agent creates expire after at most this many days.",
          default: DEFAULT_COUPON_MAX_DAYS,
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

      // Partner app: core fills {client_id} and resolves id/secret from the
      // NUVEMSHOP_OAUTH_CLIENT_* server env. The token response's user_id (the
      // store id) is kept in the credentials.
      ctx.register.auth.oauth2({
        id: "nuvemshop-oauth",
        label: "Connect with Nuvemshop",
        authorizationUrl: OAUTH_AUTHORIZE_URL,
        tokenUrl: OAUTH_TOKEN_URL,
        scopes: [],
        tokenRequestFormat: "json",
        clientId: ctx.config.field("clientId"),
        clientSecret: ctx.config.field("clientSecret"),
      });

      ctx.register.auth.apiKey({
        id: "nuvemshop-token",
        label: "Custom app access token",
        configField: "accessToken",
      });

      // LGPD webhooks (store/redact, customers/redact, customers/data_request) all
      // arrive at /v1/plugins/<id>/webhook, signed with the app secret, one JSON
      // object per delivery. Core verifies them and routes by store_id.
      ctx.register.webhookRouting({
        signature: {
          header: "x-linkedstore-hmac-sha256",
          format: "sha256-hmac",
          secretEnv: "NUVEMSHOP_OAUTH_CLIENT_SECRET",
        },
        routeKeyPath: { itemsPath: ".", keyPath: "store_id" },
        // No `dedupe`: LGPD bodies ({ store_id, event, id }) carry no delivery id
        // or timestamp, so a legitimate repeat of the same event would have the
        // same bytes as a replay and be dropped.
      });

      ctx.register.route("POST", "/webhook", { public: true }, (req, res) =>
        handleLgpdWebhook(req, res, {
          storeId: () => connectedStoreId,
          tokenRejected: async () => {
            // No credentials in this worker means there is nothing left to keep.
            if (!connected) return true;
            try {
              await nuvemshopFetch(connected.creds, connected.apiVersion, "/store");
              return false;
            } catch (error) {
              if (error instanceof NuvemshopHttpError && error.status === 401) return true;
              throw error;
            }
          },
          revokeConnection: async (reason) => {
            await pluginApiMutation("connection.revoke", { reason });
          },
          requestPrivacy: async (action, subject) =>
            (await pluginApiMutation(
              action === "erase" ? "privacy.eraseCustomer" : "privacy.exportCustomer",
              { ...subject },
            )) as { matched: number; undeliverable?: number },
          logger: globalCtx.logger,
        }),
      );

      globalCtx.logger.info("Nuvemshop plugin config, auth and LGPD webhook registered");
    },

    /**
     * Partner-app connect: save the store id from the token response as
     * `storeId`, return it as the LGPD webhook routing key, and name the store.
     */
    async onConnected(ctx) {
      const credentials = ctx.auth.get()?.credentials;
      const storeId = tokenStoreId(credentials);
      const accessToken =
        typeof credentials?.accessToken === "string" ? credentials.accessToken : undefined;
      if (!storeId) {
        ctx.logger.error("Nuvemshop connect: the token response had no store id (user_id)");
        return { routingKeys: [] };
      }

      let label: string | undefined;
      if (accessToken) {
        const creds = { storeId, accessToken };
        const apiVersion = ctx.config.getOptional<string>("apiVersion") || DEFAULT_API_VERSION;
        try {
          const store = await nuvemshopFetch<NuvemshopStore>(creds, apiVersion, "/store");
          label = pickLang(store.name, store.main_language ?? "pt");
        } catch (error) {
          ctx.logger.warn("Nuvemshop connect: could not read the store name", {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        // So an uninstall disconnects the store here right away. Without it the
        // store only disconnects on store/redact, which Nuvemshop sends later.
        const webhookUrl = uninstallWebhookUrl(process.env.HAY_PUBLIC_URL, PLUGIN_ID);
        if (!webhookUrl) {
          ctx.logger.warn(
            "Nuvemshop connect: no public HTTPS URL; app/uninstalled webhook not registered",
          );
        } else {
          try {
            const created = await ensureUninstallWebhook(
              {
                get: (path) => nuvemshopFetch(creds, apiVersion, path),
                post: (path, body) => nuvemshopFetch(creds, apiVersion, path, body),
              },
              webhookUrl,
            );
            ctx.logger.info("Nuvemshop connect: app/uninstalled webhook ready", { created });
          } catch (error) {
            ctx.logger.warn("Nuvemshop connect: could not register app/uninstalled webhook", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      return {
        routingKeys: [storeId],
        credentials: { storeId },
        account: { label: label ?? `Nuvemshop ${storeId}` },
      };
    },

    async onValidateAuth(ctx) {
      if (getAuthMode(ctx.config) === "oauth") {
        // The OAuth flow proves the connection; nothing to paste or check here.
        return true;
      }
      const creds = readCredentials(ctx.config);
      if (!creds) {
        throw new Error("Store ID and Access token are required");
      }
      const apiVersion = ctx.config.getOptional<string>("apiVersion") || DEFAULT_API_VERSION;

      try {
        const store = await nuvemshopFetch<NuvemshopStore>(creds, apiVersion, "/store");
        ctx.logger.info("Nuvemshop credentials validated", { storeId: store.id });
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.logger.error("Failed to validate Nuvemshop credentials", { error: message });
        if (message.includes("HTTP 401")) {
          throw new Error(
            "Invalid access token — check the token from your custom app " +
              "(re-issuing a token invalidates the previous one).",
          );
        }
        if (message.includes("HTTP 402")) {
          throw new Error(
            "Nuvemshop returned 402 Payment Required — the store's subscription is unpaid, " +
              "so its API is suspended.",
          );
        }
        if (message.includes("HTTP 404")) {
          throw new Error("Store not found — check the Store ID.");
        }
        throw new Error(`Could not authenticate with Nuvemshop: ${message}`);
      }
    },

    async onStart(ctx) {
      const mode = getAuthMode(ctx.config);
      ctx.logger.info("Starting Nuvemshop plugin for org", { orgId: ctx.org.id, authMode: mode });

      const creds = readCredentials(ctx.config);
      if (!creds) {
        ctx.logger.info(
          mode === "oauth"
            ? "Nuvemshop: not connected yet. Click Connect in the plugin settings. MCP not started."
            : "Nuvemshop: credentials not configured yet — MCP not started.",
        );
        return;
      }
      connectedStoreId = creds.storeId;
      const apiVersion = ctx.config.getOptional<string>("apiVersion") || DEFAULT_API_VERSION;
      connected = { creds, apiVersion };

      // Best-effort store lookup: the store's main language localizes i18n fields
      // ({es, pt, en} objects) for the agent, and main currency stamps the catalog.
      let mainLanguage = "pt";
      let currency: string | undefined;
      let storeDomains: string[] = [];
      try {
        const store = await nuvemshopFetch<NuvemshopStore>(creds, apiVersion, "/store");
        if (store.main_language) mainLanguage = store.main_language;
        currency = store.main_currency;
        storeDomains = storeHostnames(store);
      } catch (error) {
        ctx.logger.warn("Nuvemshop: could not fetch store info — using defaults", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      try {
        await ctx.mcp.startLocalStdio({
          id: "nuvemshop-mcp",
          command: "node",
          args: ["index.js"],
          cwd: "./mcp",
          env: {
            NUVEMSHOP_STORE_ID: creds.storeId,
            NUVEMSHOP_ACCESS_TOKEN: creds.accessToken,
            NUVEMSHOP_API_VERSION: apiVersion,
            NUVEMSHOP_MAIN_LANGUAGE: mainLanguage,
            ...couponEnv(ctx.config),
            ...staleTrackingEnv(ctx.config),
            ...returnInstructionsEnv(ctx.config),
          },
        });
        ctx.logger.info("Nuvemshop MCP server started successfully");
      } catch (error) {
        ctx.logger.error("Failed to start Nuvemshop MCP server", error);
        throw error;
      }

      // The chat is allowed on the store's own addresses without the merchant
      // listing them, whether the script below or a pasted snippet loads it.
      if (ctx.storefront && storeDomains.length > 0) {
        void ctx.storefront
          .setDomains(storeDomains)
          .then(() => ctx.logger.info("Nuvemshop store addresses reported", { storeDomains }))
          .catch((error) =>
            ctx.logger.warn("Nuvemshop: could not report the store addresses", {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }

      // Storefront widget (partner app only: a custom app's token cannot attach
      // the partner app's script). Never blocks the tools.
      const scriptId = parseScriptId(ctx.config.getOptional<string | number>("widgetScriptId"));
      if (mode === "oauth" && scriptId) {
        widgetScriptId = scriptId;
        const enabled = ctx.config.getOptional<boolean | string>("storefrontWidget");
        const wanted =
          enabled === false || enabled === "false"
            ? null
            : widgetParams(ctx.org.id, process.env.HAY_PUBLIC_URL);
        if (enabled !== false && enabled !== "false" && !wanted) {
          ctx.logger.warn("Nuvemshop: no public HTTPS URL; storefront widget not installed");
        } else {
          void syncStorefrontWidget(scriptsApi(creds, apiVersion), scriptId, wanted)
            .then((result) => ctx.logger.info("Nuvemshop storefront widget synced", { result }))
            .catch((error) =>
              ctx.logger.warn("Nuvemshop: could not sync the storefront widget", {
                error: error instanceof Error ? error.message : String(error),
              }),
            );
        }
      }

      // Products capability: mirror the catalog into core for `recommend_products`.
      if (ctx.productSource) {
        const productSource = ctx.productSource;
        void bulkSync(creds, apiVersion, mainLanguage, currency, productSource, {
          info: (msg, c) => ctx.logger.info(msg, c),
          error: (msg, c) => ctx.logger.error(msg, c as Record<string, unknown> | undefined),
        }).catch((err) => ctx.logger.error("Nuvemshop catalog sync failed", err));
      } else {
        ctx.logger.info(
          "Nuvemshop: productSource runtime not available — skipping catalog sync " +
            "(capability not negotiated or plugin-api credentials missing).",
        );
      }
    },

    async onConfigUpdate(ctx) {
      // The platform restarts the stdio MCP server with fresh env after this hook.
      ctx.logger.info("Nuvemshop plugin config updated");
    },

    async onDisable(ctx) {
      ctx.logger.info("Nuvemshop plugin disabled for org", { orgId: ctx.org.id });
      // Disabling the plugin takes the chat off the storefront; a plain restart does not.
      if (ctx.reason !== "disabled" || !connected || !widgetScriptId) return;
      try {
        const result = await syncStorefrontWidget(
          scriptsApi(connected.creds, connected.apiVersion),
          widgetScriptId,
          null,
        );
        ctx.logger.info("Nuvemshop storefront widget removed on disable", { result });
      } catch (error) {
        ctx.logger.warn("Nuvemshop: could not remove the storefront widget", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
});
