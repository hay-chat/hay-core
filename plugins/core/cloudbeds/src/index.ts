/**
 * Cloudbeds Plugin
 *
 * Connects a hotel's Cloudbeds PMS so the guest-support agent can answer
 * questions about the property, quote rooms and rates for dates, open the
 * guest's own reservation (confirmation number plus last name or email), pass
 * a request to the front desk, and change the dates or cancel a direct booking
 * (both held for approval). Spawns a local Node MCP server (./mcp/index.js)
 * over the Cloudbeds API v1.3 (https://api.cloudbeds.com/api/v1.3).
 *
 * Two connection modes (`authMode`, see ./connection.ts): Hay.chat's Cloudbeds
 * partner app over OAuth 2.0, or a property API key.
 *
 * @see https://developers.cloudbeds.com/docs/authentication-1
 * @see https://developers.cloudbeds.com/reference/about-pms-api
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { defaultAuthMode, getAuthMode, readConnection } from "./connection.js";

const API_BASE = "https://api.cloudbeds.com/api/v1.3";
const VALIDATE_TIMEOUT_MS = 15000;

/**
 * Scopes the tools need: property details and availability, reading and
 * updating reservations (notes, dates, status). For a partner app Cloudbeds
 * also takes them from the App Details page.
 */
const SCOPES = ["read:hotel", "read:room", "read:reservation", "write:reservation"];

interface HotelsResponse {
  success?: boolean;
  message?: string;
  data?: Array<{ propertyID?: string | number; propertyName?: string }>;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Cloudbeds",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with Cloudbeds: approve Hay.chat in your Cloudbeds account. API key: paste a " +
          "property API key from Cloudbeds.",
        options: [
          { label: "Connect with Cloudbeds (recommended)", value: "oauth" },
          { label: "API key", value: "apiKey" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (CLOUDBEDS_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "CLOUDBEDS_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (CLOUDBEDS_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "CLOUDBEDS_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      apiKey: {
        type: "string",
        label: "API key",
        description:
          "In Cloudbeds: Account → Apps & Marketplace → API Credentials → New Credentials, then " +
          "Create in the API Key column with the scopes read:hotel, read:room, read:reservation " +
          "and write:reservation. It starts with cbat_.",
        // Required in API-key mode only; onValidateAuth enforces it there.
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "apiKey" },
      },
      propertyId: {
        type: "string",
        label: "Property ID",
        description:
          "Only when the connection covers several properties (an organization): the ID of the " +
          "property this agent answers for. Leave empty for a single property.",
        required: false,
        advanced: true,
      },
    });

    // Hay.chat's Cloudbeds partner app: core resolves id/secret from the
    // CLOUDBEDS_CLIENT_* server env.
    ctx.register.auth.oauth2({
      id: "cloudbeds-oauth",
      label: "Connect with Cloudbeds",
      authorizationUrl: `${API_BASE}/oauth`,
      tokenUrl: `${API_BASE}/access_token`,
      scopes: SCOPES,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.auth.apiKey({
      id: "cloudbeds-api-key",
      label: "Cloudbeds API key",
      configField: "apiKey",
    });

    globalCtx.logger.info("Cloudbeds plugin config and auth registered");
  },

  /** Connection test: GET /getHotels, and the chosen property must be among them. */
  async onValidateAuth(ctx) {
    const mode = getAuthMode(ctx.config);
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (mode === "oauth" && !ctx.auth.get()) return true;
      throw new Error(connection.missing);
    }

    const url = new URL(`${API_BASE}/getHotels`);
    url.searchParams.set("pageSize", "20");
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${connection.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Cloudbeds: ${message}`);
    }

    const body = (await response.json().catch(() => null)) as HotelsResponse | null;
    if (response.status === 401 || response.status === 403) {
      ctx.logger.warn("Cloudbeds validation failed", { status: response.status, mode });
      throw new Error(
        mode === "oauth"
          ? "Cloudbeds rejected the connection. Connect again."
          : "Cloudbeds rejected the API key. Create a new one under Account → Apps & Marketplace " +
              "→ API Credentials, with the read:hotel scope among others.",
      );
    }
    if (!response.ok || !body || body.success === false) {
      ctx.logger.warn("Cloudbeds validation failed", { status: response.status, mode });
      throw new Error(
        body?.message
          ? `Cloudbeds refused: ${body.message}`
          : `Cloudbeds answered with status ${response.status}. Try again later.`,
      );
    }

    const hotels = body.data ?? [];
    const listing = hotels
      .slice(0, 10)
      .map((h) => `${h.propertyID} (${h.propertyName ?? "unnamed"})`)
      .join(", ");
    if (connection.propertyId) {
      if (!hotels.some((h) => String(h.propertyID) === connection.propertyId)) {
        throw new Error(
          `This connection has no access to property ${connection.propertyId}. It covers: ${listing}.`,
        );
      }
      return true;
    }
    if (hotels.length === 0) throw new Error("This Cloudbeds connection covers no property.");
    if (hotels.length > 1) {
      throw new Error(
        `This connection covers ${hotels.length} properties. Set the Property ID (Advanced) to the ` +
          `one this agent answers for: ${listing}.`,
      );
    }
    return true;
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      ctx.logger.info(`Cloudbeds: ${connection.missing} MCP not started.`);
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "cloudbeds-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the OAuth access token changes while the worker runs.
      env: () => {
        const current = readConnection(ctx.config, ctx.auth);
        if ("missing" in current) {
          throw new Error("Cloudbeds is not connected. Connect it again in the plugin settings.");
        }
        const env: Record<string, string> = { CLOUDBEDS_ACCESS_TOKEN: current.token };
        if (current.propertyId) env.CLOUDBEDS_PROPERTY_ID = current.propertyId;
        return env;
      },
    });
    ctx.logger.info("Cloudbeds MCP server started", { orgId: ctx.org.id, mode: connection.mode });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Cloudbeds plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Cloudbeds plugin disabled", { orgId: ctx.org.id });
  },
}));
