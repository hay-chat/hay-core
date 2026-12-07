/**
 * Gorgias Plugin
 *
 * Connects a Gorgias helpdesk so the agent can look a customer up with their
 * recent tickets, hand a conversation to the team as a ticket with a summary,
 * and work an existing ticket (reply, internal note, assign, tag, status).
 * Spawns a local Node MCP server (./mcp/index.js) over the Gorgias REST API.
 *
 * Two connection modes (`authMode`, see ./connection.ts):
 *
 * - `oauth` (default when the server sets GORGIAS_CLIENT_ID): Hay.chat's public
 *   Gorgias app. Endpoints live on the merchant's own subdomain, so the URLs use
 *   core's `{shop}` placeholder, filled from the `shopDomain` field.
 * - `apiKey`: the email of a Gorgias user plus an API key (HTTP Basic).
 *
 * Also answers core's hand-off ticket routes (`tickets` capability, ./tickets.ts).
 *
 * @see https://developers.gorgias.com/reference/introduction
 */

import {
  defineHayPlugin,
  TICKET_CREATE_ROUTE,
  TICKET_FORM_ROUTE,
  type HayStartContext,
  type TicketCreateRequest,
} from "@hay/plugin-sdk";
import {
  apiBaseUrl,
  defaultAuthMode,
  getAuthMode,
  readAccessToken,
  readConnection,
} from "./connection.js";
import { createTicket, readTicketForm } from "./tickets.js";

const VALIDATE_TIMEOUT_MS = 15000;

/**
 * What the tools need, nothing more. `offline` returns the refresh token core
 * uses to renew the 24-hour access token.
 * TODO(verify): whether adding a tag that does not exist yet needs `tags:write`
 * or `tickets:write` alone is enough.
 */
const OAUTH_SCOPES = [
  "offline",
  "users:read",
  "customers:read",
  "tickets:read",
  "tickets:write",
  "tags:write",
];

const NOT_CONNECTED = { ok: false, code: "NOT_CONNECTED", message: "Gorgias is not connected" };

export default defineHayPlugin((globalCtx) => {
  /** This org's runtime context, set by onStart: the hand-off routes read fresh credentials from it. */
  let orgCtx: HayStartContext | null = null;

  const connection = () => {
    if (!orgCtx) return null;
    const result = readConnection(orgCtx.config, orgCtx.auth);
    return result.ok ? result.connection : null;
  };

  return {
    name: "Gorgias",

    onInitialize(ctx) {
      ctx.register.config({
        authMode: {
          type: "string",
          label: "Connection mode",
          description:
            "Connect with Gorgias: approve Hay.chat in your helpdesk in one click. " +
            "API key: paste an API key from Settings → REST API in Gorgias.",
          options: [
            { label: "Connect with Gorgias (recommended)", value: "oauth" },
            { label: "API key", value: "apiKey" },
          ],
          default: defaultAuthMode(),
        },
        shopDomain: {
          type: "string",
          label: "Gorgias subdomain",
          description: 'The first part of your helpdesk address: "acme" for acme.gorgias.com.',
          placeholder: "acme",
          required: true,
        },
        email: {
          type: "string",
          label: "Gorgias user email",
          description:
            "Email of the Gorgias user the API key belongs to. Replies and notes are written as " +
            "this user, with this user's permissions.",
          // Required in API key mode only; onValidateAuth enforces it there.
          required: false,
          showWhen: { field: "authMode", equals: "apiKey" },
        },
        apiKey: {
          type: "string",
          label: "API key",
          description: "Created in Gorgias under Settings → REST API → Create API key.",
          required: false,
          encrypted: true,
          showWhen: { field: "authMode", equals: "apiKey" },
        },
        clientId: {
          type: "string",
          label: "OAuth client ID",
          description: "Set by the Hay.chat server (GORGIAS_CLIENT_ID). Leave empty.",
          required: false,
          serverOnly: true,
          advanced: true,
          env: "GORGIAS_CLIENT_ID",
          showWhen: { field: "authMode", equals: "oauth" },
        },
        clientSecret: {
          type: "string",
          label: "OAuth client secret",
          description: "Set by the Hay.chat server (GORGIAS_CLIENT_SECRET). Leave empty.",
          required: false,
          encrypted: true,
          serverOnly: true,
          advanced: true,
          env: "GORGIAS_CLIENT_SECRET",
          showWhen: { field: "authMode", equals: "oauth" },
        },
      });

      // Hay.chat's public Gorgias app. Core fills {shop} from `shopDomain`, so the
      // field holds the bare subdomain ("acme") and the host suffix is fixed here.
      ctx.register.auth.oauth2({
        id: "gorgias-oauth",
        label: "Connect with Gorgias",
        authorizationUrl: "https://{shop}.gorgias.com/oauth/authorize",
        tokenUrl: "https://{shop}.gorgias.com/oauth/token",
        scopes: OAUTH_SCOPES,
        clientId: ctx.config.field("clientId"),
        clientSecret: ctx.config.field("clientSecret"),
      });

      ctx.register.auth.apiKey({
        id: "gorgias-api-key",
        label: "Gorgias API key",
        configField: "apiKey",
      });

      // Hand-off tickets (core-only routes): the prefill form and raising a ticket
      // when nobody on the team can take a conversation.
      ctx.register.route("POST", TICKET_FORM_ROUTE, async (_req, res) => {
        const conn = connection();
        res.status(200).json(conn ? await readTicketForm(conn) : NOT_CONNECTED);
      });
      ctx.register.route("POST", TICKET_CREATE_ROUTE, async (req, res) => {
        const conn = connection();
        if (!conn) {
          res.status(200).json(NOT_CONNECTED);
          return;
        }
        const result = await createTicket(conn, req.body as TicketCreateRequest);
        if (!result.ok) {
          globalCtx.logger.warn("Gorgias hand-off ticket failed", {
            code: result.code,
            message: result.message,
          });
        }
        res.status(200).json(result);
      });

      globalCtx.logger.info("Gorgias plugin config, auth and routes registered");
    },

    /**
     * Connection test: read the connected user (`GET /api/users/0`), the same
     * account every note and reply is written as.
     */
    async onValidateAuth(ctx) {
      const mode = getAuthMode(ctx.config);
      const rawDomain = ctx.config.getOptional<string>("shopDomain");
      if (mode === "oauth") {
        // The OAuth URLs append ".gorgias.com" themselves, so a full address breaks them.
        if (typeof rawDomain === "string" && rawDomain.includes(".")) {
          throw new Error(
            'Enter only your Gorgias subdomain: "acme" for acme.gorgias.com, without ".gorgias.com".',
          );
        }
        // Before the OAuth flow finishes there is no token yet; nothing to check.
        if (!readAccessToken(ctx.config, ctx.auth)) return true;
      }

      const result = readConnection(ctx.config, ctx.auth);
      if (!result.ok) throw new Error(result.reason);
      const { subdomain, authorization } = result.connection;

      let response: Response;
      try {
        response = await fetch(`${apiBaseUrl(subdomain)}/api/users/0`, {
          headers: { Authorization: authorization, Accept: "application/json" },
          signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Could not reach ${subdomain}.gorgias.com: ${message}. Check the subdomain.`,
        );
      }

      if (response.ok) return true;
      ctx.logger.warn("Gorgias credential check failed", { status: response.status });
      if (response.status === 401 && mode === "oauth") {
        throw new Error("Gorgias rejected the connection. Connect again.");
      }
      if (response.status === 401) {
        throw new Error(
          "Gorgias rejected the email and API key. Check that the email is the one of the user " +
            "who created the key, and that the key was not revoked.",
        );
      }
      if (response.status === 403) {
        throw new Error(
          "This Gorgias user may not read users. Use a user with the Agent role or higher.",
        );
      }
      if (response.status === 404) {
        throw new Error(
          `No Gorgias helpdesk answers at ${subdomain}.gorgias.com. Check the subdomain.`,
        );
      }
      throw new Error(`Gorgias answered with status ${response.status}. Try again later.`);
    },

    async onStart(ctx) {
      orgCtx = ctx;
      const result = readConnection(ctx.config, ctx.auth);
      if (!result.ok) {
        ctx.logger.info(`Gorgias: ${result.reason} MCP not started.`);
        return;
      }

      // TODO: an OAuth access token lasts 24 hours and this server keeps the one it
      // started with. A worker that stays busy for longer than that gets AUTH_FAILED
      // until it restarts; the SDK has no way yet to hand a refreshed token to a
      // running stdio server.
      await ctx.mcp.startLocalStdio({
        id: "gorgias-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        env: {
          GORGIAS_SUBDOMAIN: result.connection.subdomain,
          GORGIAS_AUTHORIZATION: result.connection.authorization,
        },
      });
      ctx.logger.info("Gorgias MCP server started", {
        orgId: ctx.org.id,
        mode: result.connection.mode,
      });
    },

    // The platform restarts the MCP server on config changes; the routes read
    // config through orgCtx on every request.
    async onConfigUpdate(ctx) {
      ctx.logger.info("Gorgias plugin config updated");
    },

    async onDisable(ctx) {
      orgCtx = null;
      ctx.logger.info("Gorgias plugin disabled", { orgId: ctx.org.id });
    },
  };
});
