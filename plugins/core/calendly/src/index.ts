/**
 * Calendly Plugin
 *
 * Connects a Calendly account so the agent can run the scheduling playbooks:
 * list the event types, find open times, book a meeting for the customer (or
 * send a single-use booking link), find the customer's meetings and cancel one.
 *
 * Spawns a local Node MCP server (./mcp/index.js) over the Calendly API v2.
 * Tool names follow the Cal.com plugin so scheduling playbooks port between the
 * two (list_event_types, get_available_slots, create_booking, ...).
 *
 * Two connection modes (`authMode`, see ./connection.ts): Hay.chat's Calendly
 * OAuth app (CALENDLY_CLIENT_ID / CALENDLY_CLIENT_SECRET on the server), or a
 * personal access token the merchant pastes.
 *
 * @see https://developer.calendly.com/api-docs
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  API_BASE_URL,
  OAUTH_SCOPES,
  defaultAuthMode,
  getAuthMode,
  readAccessToken,
  validationError,
} from "./connection.js";

const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Calendly",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with Calendly: approve Hay.chat in your Calendly account in one click. " +
          "Personal access token: paste a token you created in Calendly.",
        options: [
          { label: "Connect with Calendly (recommended)", value: "oauth" },
          { label: "Personal access token", value: "token" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (CALENDLY_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "CALENDLY_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (CALENDLY_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "CALENDLY_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      accessToken: {
        type: "string",
        label: "Personal access token",
        description:
          "Create one in Calendly under Integrations & apps → API and webhooks → Personal " +
          `access tokens, with the scopes ${OAUTH_SCOPES.join(", ")}.`,
        // Required in token mode only; onValidateAuth enforces it there.
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "token" },
      },
    });

    // Hay.chat's Calendly OAuth app: core resolves id/secret from the
    // CALENDLY_CLIENT_* server env and sends the registered callback.
    ctx.register.auth.oauth2({
      id: "calendly-oauth",
      label: "Connect with Calendly",
      authorizationUrl: "https://auth.calendly.com/oauth/authorize",
      tokenUrl: "https://auth.calendly.com/oauth/token",
      scopes: OAUTH_SCOPES,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.auth.apiKey({
      id: "calendly-token",
      label: "Calendly personal access token",
      configField: "accessToken",
    });

    globalCtx.logger.info("Calendly plugin config and auth registered");
  },

  /** Connection test: GET /users/me, the account every tool acts as. */
  async onValidateAuth(ctx) {
    const mode = getAuthMode(ctx.config);
    const token = readAccessToken(ctx.config, ctx.auth);
    if (!token) {
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (mode === "oauth") return true;
      throw new Error("The Calendly personal access token is required");
    }

    let response: Response;
    try {
      response = await fetch(`${API_BASE_URL}/users/me`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Calendly: ${message}`);
    }

    if (response.ok) return true;
    ctx.logger.warn("Calendly token validation failed", { status: response.status, mode });
    throw new Error(validationError(response.status, mode));
  },

  async onStart(ctx) {
    const token = readAccessToken(ctx.config, ctx.auth);
    if (!token) {
      ctx.logger.info(
        getAuthMode(ctx.config) === "oauth"
          ? "Calendly: not connected yet. Click Connect in the plugin settings. MCP not started."
          : "Calendly: personal access token not configured, MCP not started.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "calendly-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: core refreshes the 2-hour OAuth token while the worker runs.
      env: () => {
        const current = readAccessToken(ctx.config, ctx.auth);
        if (!current) {
          throw new Error("Calendly is not connected. Connect it again in the plugin settings.");
        }
        return { CALENDLY_ACCESS_TOKEN: current };
      },
    });
    ctx.logger.info("Calendly MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Calendly plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Calendly plugin disabled", { orgId: ctx.org.id });
  },
}));
