/**
 * Guesty plugin
 *
 * Connects a Guesty account (property management for short-term rentals) so
 * the agent can support guests whose stays come from Airbnb, Booking.com,
 * Vrbo or direct bookings: find the guest's reservation (gated on the
 * confirmation code plus the email, phone or last name on it), answer
 * questions about the property, share check-in details with that guest only
 * when the reservation is confirmed and arrival is near, check availability
 * and prices, note the reservation and hand requests to the team.
 *
 * Auth: the host creates an OAuth application in Guesty (Integrations →
 * Developer tools → OAuth applications) and pastes its client ID and secret.
 * The worker exchanges them for a 24-hour bearer token (OAuth client
 * credentials) and keeps it in plugin state, because Guesty allows only five
 * tokens a day per client ID (see ./guesty-auth.ts). The MCP server gets the
 * token; it renews it itself only if it outlives it.
 *
 * @see https://open-api-docs.guesty.com/docs/authentication
 * @see https://open-api-docs.guesty.com/docs/rate-limits
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { API_BASE, ensureToken, forgetToken, GuestyAuthError, type GuestyToken } from "./guesty-auth.js";

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

const DEFAULT_CHECK_IN_DAYS = 2;

function readCredentials(config: ConfigReader): { clientId: string; clientSecret: string } | null {
  const clientId = config.getOptional<string>("clientId")?.trim();
  const clientSecret = config.getOptional<string>("clientSecret")?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function checkInDays(config: ConfigReader): number {
  const raw = Number(config.getOptional<number | string>("checkInDetailsDaysBefore"));
  return Number.isInteger(raw) && raw >= 0 && raw <= 14 ? raw : DEFAULT_CHECK_IN_DAYS;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Guesty",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Guesty plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "In Guesty open Integrations → Developer tools → OAuth applications, create an " +
          "application and copy its client ID.",
        required: true,
        encrypted: false,
      },
      clientSecret: {
        type: "string",
        label: "Client secret",
        description:
          "The client secret of the same application. Guesty shows it only once. Stored encrypted.",
        required: true,
        encrypted: true,
      },
      checkInDetailsDaysBefore: {
        type: "number",
        label: "Share check-in details from (days before arrival)",
        description:
          "How many days before check-in the assistant may give a verified guest the address, " +
          "entry instructions and door code. 0 means on the arrival day only.",
        required: false,
        default: DEFAULT_CHECK_IN_DAYS,
        advanced: true,
      },
    });

    // Client credentials pasted by the host: modelled as an API key whose
    // secret half is clientSecret (its presence gates startup).
    ctx.register.auth.apiKey({
      id: "guesty-apikey",
      label: "Guesty OAuth application",
      configField: "clientSecret",
    });
  },

  async onValidateAuth(ctx) {
    const creds = readCredentials(ctx.config);
    if (!creds) throw new Error("Client ID and client secret are both required");

    let token: GuestyToken;
    try {
      token = await ensureToken({ state: globalCtx.state, ...creds, logger: ctx.logger });
    } catch (error) {
      if (error instanceof GuestyAuthError) throw new Error(error.message);
      throw error;
    }

    // Cheapest call that proves the token reads the account.
    const res = await fetch(`${API_BASE}/v1/listings?limit=1&fields=_id`, {
      headers: { Authorization: `Bearer ${token.accessToken}`, Accept: "application/json" },
    });
    if (res.status === 401) {
      await forgetToken(globalCtx.state);
      throw new Error("Guesty rejected the access token. Check the client ID and secret and try again.");
    }
    if (res.status === 403) {
      throw new Error(
        "Guesty accepted the application but it cannot read listings. Use an account admin's " +
          "OAuth application with Open API access.",
      );
    }
    if (!res.ok) {
      throw new Error(`Could not reach Guesty (HTTP ${res.status}). Try again in a moment.`);
    }
    ctx.logger.info("Guesty credentials validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Guesty: not connected yet, MCP not started.");
      return;
    }
    const creds = readCredentials(ctx.config);
    if (!creds) {
      ctx.logger.warn("Guesty credentials incomplete, MCP server not started.");
      return;
    }
    if (!globalCtx.state) {
      ctx.logger.warn("Guesty: no plugin state available; the access token is not kept across restarts");
    }

    let token: GuestyToken;
    try {
      token = await ensureToken({ state: globalCtx.state, ...creds, logger: ctx.logger });
    } catch (error) {
      // Stay installed but degraded; the host reconnects or waits for the token quota.
      ctx.logger.error("Guesty: could not get an access token, MCP not started", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "guesty-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        GUESTY_ACCESS_TOKEN: token.accessToken,
        GUESTY_TOKEN_EXPIRES_AT: token.expiresAt,
        GUESTY_CLIENT_ID: creds.clientId,
        GUESTY_CLIENT_SECRET: creds.clientSecret,
        GUESTY_CHECKIN_DAYS_BEFORE: String(checkInDays(ctx.config)),
      },
    });
    ctx.logger.info("Guesty MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server after this hook; onStart
    // fetches a new token only when the client ID or secret changed.
    ctx.logger.info("Guesty plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Guesty plugin disabled", { orgId: ctx.org.id });
  },
}));
