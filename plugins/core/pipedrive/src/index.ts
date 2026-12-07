/**
 * Pipedrive Plugin
 *
 * Connects a Pipedrive CRM account so the support agent can recognise who it is
 * talking to (person, organization, deals, leads, next activities), keep the
 * contact up to date, open or move a deal, log what happened in the chat as a
 * note, schedule a follow-up for the sales team, and turn a sales question in
 * the chat into a lead. Spawns a local Node MCP server (./mcp/index.js) over the
 * Pipedrive REST API (v2 where it exists; notes and leads are v1 only).
 *
 * Two connection modes (`authMode`, see ./connection.ts):
 *
 * - `oauth` (default when the server sets PIPEDRIVE_CLIENT_ID): Hay.chat's own
 *   Pipedrive app from the Developer Hub. Core runs the flow, stores the tokens,
 *   keeps the token response's `api_domain` and refreshes the hourly token.
 * - `token`: the merchant's personal API token plus their company domain.
 *
 * Pipedrive also hosts an MCP server (mcp.pipedrive.ai). It is not used: its
 * tools are not published, so they cannot be risk-classified, and it cannot
 * limit person lookups to the verified customer in the conversation.
 *
 * @see https://developers.pipedrive.com/docs/api/v1
 * @see https://pipedrive.readme.io/docs/marketplace-oauth-authorization
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { authHeaders, defaultAuthMode, getAuthMode, readConnection } from "./connection.js";

const OAUTH_BASE_URL = "https://oauth.pipedrive.com";
const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Pipedrive",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with Pipedrive: approve Hay.chat in your Pipedrive account in one click. " +
          "API token: paste your personal API token and company domain.",
        options: [
          { label: "Connect with Pipedrive (recommended)", value: "oauth" },
          { label: "API token", value: "token" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (PIPEDRIVE_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "PIPEDRIVE_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (PIPEDRIVE_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "PIPEDRIVE_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      companyDomain: {
        type: "string",
        label: "Company domain",
        description:
          "The part before .pipedrive.com in your Pipedrive address, e.g. acme for " +
          "acme.pipedrive.com.",
        // Required in token mode only; onValidateAuth enforces it there.
        required: false,
        showWhen: { field: "authMode", equals: "token" },
      },
      apiToken: {
        type: "string",
        label: "API token",
        description:
          "Your personal API token: in Pipedrive click your account name (top right) → Company " +
          "settings → Personal preferences → API. The agent acts as this user and sees what " +
          "they can see.",
        // Required in token mode only; onValidateAuth enforces it there.
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "token" },
      },
    });

    // Hay.chat's Pipedrive app: core resolves id/secret from the PIPEDRIVE_CLIENT_*
    // server env. Pipedrive takes the scopes from the app's Developer Hub
    // settings, not from the authorize URL, so none are listed here.
    ctx.register.auth.oauth2({
      id: "pipedrive-oauth",
      label: "Connect with Pipedrive",
      authorizationUrl: `${OAUTH_BASE_URL}/oauth/authorize`,
      tokenUrl: `${OAUTH_BASE_URL}/oauth/token`,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.auth.apiKey({
      id: "pipedrive-token",
      label: "Pipedrive API token",
      configField: "apiToken",
    });

    globalCtx.logger.info("Pipedrive plugin config and auth registered");
  },

  /** Connection test: GET /api/v1/users/me on the account's own company domain. */
  async onValidateAuth(ctx) {
    const mode = getAuthMode(ctx.config);
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (mode === "oauth" && !ctx.auth.get()) return true;
      throw new Error(connection.missing);
    }

    let response: Response;
    try {
      response = await fetch(`${connection.baseUrl}/api/v1/users/me`, {
        headers: { ...authHeaders(connection), Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Pipedrive at ${connection.baseUrl}: ${message}`);
    }

    if (response.ok) return true;
    ctx.logger.warn("Pipedrive validation failed", { status: response.status, mode });
    if (response.status === 401 && mode === "oauth") {
      throw new Error("Pipedrive rejected the connection. Connect again.");
    }
    if (response.status === 401) {
      throw new Error(
        "Pipedrive rejected the API token. Copy it again from Company settings → Personal " +
          "preferences → API.",
      );
    }
    if (response.status === 404) {
      throw new Error(
        `No Pipedrive company answers at ${connection.baseUrl}. Check the company domain.`,
      );
    }
    throw new Error(`Pipedrive answered with status ${response.status}. Try again later.`);
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      ctx.logger.info(`Pipedrive: ${connection.missing} MCP not started.`);
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "pipedrive-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: core refreshes the hourly OAuth token while the worker runs.
      env: () => {
        const current = readConnection(ctx.config, ctx.auth);
        if ("missing" in current) throw new Error(current.missing);
        const env: Record<string, string> = { PIPEDRIVE_API_BASE: current.baseUrl };
        if (current.mode === "oauth") env.PIPEDRIVE_ACCESS_TOKEN = current.accessToken;
        else env.PIPEDRIVE_API_TOKEN = current.apiToken;
        return env;
      },
    });
    ctx.logger.info("Pipedrive MCP server started", { orgId: ctx.org.id, mode: connection.mode });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Pipedrive plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Pipedrive plugin disabled", { orgId: ctx.org.id });
  },
}));
