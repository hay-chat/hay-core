/**
 * Attio Plugin
 *
 * Connects an Attio CRM workspace so the support agent can recognise who it is
 * talking to (person, company, deals, lists), keep the contact up to date, find
 * or create a company by its domain, open or move a deal, log what happened in
 * the chat as a note, create a follow-up task for the team, and add a lead from
 * the chat to a list (an inbound pipeline). Spawns a local Node MCP server
 * (./mcp/index.js) over the Attio REST API v2.
 *
 * Two connection modes (`authMode`, see ./connection.ts):
 *
 * - `oauth` (default when the server sets ATTIO_CLIENT_ID): Hay.chat's own Attio
 *   app from build.attio.com. Core runs the flow and stores the token.
 * - `token`: a workspace access token the merchant generates in Attio.
 *
 * Attio also hosts an MCP server (mcp.attio.com). It is not used: its ~50
 * generic tools (search any record, read emails and call recordings, run SQL)
 * cannot be limited to the verified customer in the conversation, and the list
 * changes as Attio ships tools, so it cannot be risk-classified up front.
 *
 * @see https://docs.attio.com/rest-api/overview
 * @see https://docs.attio.com/mcp/overview
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  ATTIO_API_BASE,
  defaultAuthMode,
  getAuthMode,
  mcpEnv,
  readConnection,
} from "./connection.js";

const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Attio",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with Attio: a workspace admin approves Hay.chat in one click. Access token: " +
          "paste a token generated in Attio's developer settings.",
        options: [
          { label: "Connect with Attio (recommended)", value: "oauth" },
          { label: "Access token", value: "token" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (ATTIO_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "ATTIO_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (ATTIO_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "ATTIO_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      apiKey: {
        type: "string",
        label: "Access token",
        description:
          "In Attio open Workspace settings → Developers, create an integration, give it the " +
          "scopes listed in the Hay.chat docs and copy its access token.",
        // Required in token mode only; onValidateAuth enforces it there.
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "token" },
      },
      dealOwnerEmail: {
        type: "string",
        label: "Default owner",
        description:
          "Email of the Attio workspace member who owns deals and tasks the agent creates. " +
          "Empty: the member who connected Attio.",
        required: false,
      },
      leadList: {
        type: "string",
        label: "Lead list",
        description:
          'Name of the Attio list chat leads go to, e.g. "Inbound leads". Empty: the agent ' +
          "must name a list.",
        required: false,
      },
    });

    // Hay.chat's Attio app: core resolves id/secret from the ATTIO_CLIENT_* server
    // env. Attio takes the scopes from the app's settings at build.attio.com, not
    // from the authorize URL, so none are listed here. Without `token_level`
    // the token is workspace-level, which a workspace admin grants.
    ctx.register.auth.oauth2({
      id: "attio-oauth",
      label: "Connect with Attio",
      authorizationUrl: "https://app.attio.com/authorize",
      tokenUrl: "https://app.attio.com/oauth/token",
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.auth.apiKey({
      id: "attio-token",
      label: "Attio access token",
      configField: "apiKey",
    });

    globalCtx.logger.info("Attio plugin config and auth registered");
  },

  /** Connection test: GET /v2/self says whether the token is active, and for which workspace. */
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
      response = await fetch(`${ATTIO_API_BASE}/v2/self`, {
        headers: { Authorization: `Bearer ${connection.accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Attio: ${message}`);
    }

    const rejected =
      mode === "oauth"
        ? "Attio rejected the connection. Connect again."
        : "Attio rejected the access token. Copy it again from Workspace settings → Developers.";
    if (response.status === 401 || response.status === 403) {
      ctx.logger.warn("Attio validation failed", { status: response.status, mode });
      throw new Error(rejected);
    }
    if (!response.ok) {
      ctx.logger.warn("Attio validation failed", { status: response.status, mode });
      throw new Error(`Attio answered with status ${response.status}. Try again later.`);
    }
    const body = (await response.json().catch(() => null)) as { active?: boolean } | null;
    if (body?.active !== true) throw new Error(rejected);
    return true;
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      ctx.logger.info(`Attio: ${connection.missing} MCP not started.`);
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "attio-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call, so a new token reaches the server.
      env: () => {
        const current = readConnection(ctx.config, ctx.auth);
        if ("missing" in current) {
          throw new Error("Attio is not connected. Connect it again in the plugin settings.");
        }
        return mcpEnv(current, ctx.config);
      },
    });
    ctx.logger.info("Attio MCP server started", { orgId: ctx.org.id, mode: connection.mode });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Attio plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Attio plugin disabled", { orgId: ctx.org.id });
  },
}));
