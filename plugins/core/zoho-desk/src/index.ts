/**
 * Zoho Desk Plugin
 *
 * Connects a Zoho Desk help desk so the agent can find a customer's tickets,
 * read a ticket with its thread, open a ticket for the team, reply to the
 * customer or leave a private comment, change status and priority, and answer
 * from the knowledge base (see mcp/index.js). It also answers core's hand-off
 * ticket routes (`tickets` capability) when nobody on the team is available.
 *
 * Connecting: Hay.chat's own Zoho app (API Console, server-based client with
 * Multi-DC enabled). Core runs the OAuth flow at the accounts server Zoho
 * names on the callback (the account's data center), keeps the token
 * response's `api_domain` and refreshes the 1-hour access token there; every
 * tool call and hand-off reads the current token. See ./connection.ts.
 *
 * @see https://desk.zoho.com/DeskAPIDocument
 */

import {
  defineHayPlugin,
  TICKET_CREATE_ROUTE,
  TICKET_FORM_ROUTE,
  type TicketCreateRequest,
} from "@hay/plugin-sdk";
import {
  ACCOUNTS_SERVER_CALLBACK_PARAM,
  AUTHORIZATION_URL,
  OAUTH_SCOPES,
  TOKEN_URL,
  checkConnection,
  readConnection,
  type Connection,
} from "./connection.js";
import { createTicket, readTicketForm } from "./tickets.js";


const NOT_CONNECTED = { ok: false, code: "NOT_CONNECTED", message: "Zoho Desk is not connected" };

type ConfigReader = Parameters<typeof readConnection>[0];
type AuthReader = Parameters<typeof readConnection>[1];

export default defineHayPlugin((globalCtx) => {
  /**
   * This org's config and auth, kept by onStart. Both are live views the worker
   * refreshes before each request, so the hand-off routes read the current token.
   */
  let orgState: { config: ConfigReader; auth: AuthReader } | null = null;

  function connection(): Connection | null {
    if (!orgState) return null;
    const current = readConnection(orgState.config, orgState.auth);
    return "missing" in current ? null : current;
  }

  return {
    name: "Zoho Desk",

    onInitialize(ctx) {
      ctx.register.config({
        clientId: {
          type: "string",
          label: "OAuth client ID",
          description: "Set by the Hay.chat server (ZOHO_DESK_CLIENT_ID). Leave empty.",
          required: false,
          serverOnly: true,
          env: "ZOHO_DESK_CLIENT_ID",
        },
        clientSecret: {
          type: "string",
          label: "OAuth client secret",
          description: "Set by the Hay.chat server (ZOHO_DESK_CLIENT_SECRET). Leave empty.",
          required: false,
          encrypted: true,
          serverOnly: true,
          env: "ZOHO_DESK_CLIENT_SECRET",
        },
        defaultDepartment: {
          type: "string",
          label: "Default department",
          description:
            "The department new tickets go to, exactly as named in Zoho Desk, e.g. \"Support\". " +
            "Leave empty to use your portal's default department.",
          required: false,
        },
        orgId: {
          type: "string",
          label: "Organization ID",
          description:
            "Only if requests fail with an organization error: your Zoho Desk organization ID " +
            "(Setup → Developer Space → API). Leave empty otherwise.",
          required: false,
          advanced: true,
        },
      });

      // Hay.chat's Zoho app: core resolves id/secret from the ZOHO_DESK_CLIENT_*
      // server env. access_type=offline returns a refresh token; prompt=consent
      // returns one again on reconnect.
      ctx.register.auth.oauth2({
        id: "zoho-desk-oauth",
        label: "Connect with Zoho Desk",
        authorizationUrl: AUTHORIZATION_URL,
        tokenUrl: TOKEN_URL,
        scopes: OAUTH_SCOPES,
        scopeSeparator: ",",
        authorizationParams: { access_type: "offline", prompt: "consent" },
        // Zoho sends a user of another data center back with `accounts-server`
        // (e.g. https://accounts.zoho.eu): the code is exchanged, and the token
        // refreshed, on that server. Core accepts only the manifest's oauthHosts.
        tokenHostFromCallbackParam: ACCOUNTS_SERVER_CALLBACK_PARAM,
        clientId: ctx.config.field("clientId"),
        clientSecret: ctx.config.field("clientSecret"),
      });

      // Hand-off tickets (core-only routes): the prefill form and raising a ticket
      // when nobody on the team can take a conversation.
      ctx.register.route("POST", TICKET_FORM_ROUTE, async (_req, res) => {
        const current = connection();
        res.status(200).json(current ? await readTicketForm(current) : NOT_CONNECTED);
      });
      ctx.register.route("POST", TICKET_CREATE_ROUTE, async (req, res) => {
        const current = connection();
        if (!current || !orgState) {
          res.status(200).json(NOT_CONNECTED);
          return;
        }
        const result = await createTicket(current, req.body as TicketCreateRequest, {
          defaultDepartment: orgState.config.getOptional<string>("defaultDepartment")?.trim(),
          onCommentFailed: (ticketId, error) => {
            globalCtx.logger.warn("Zoho Desk hand-off comment failed; the ticket has no summary", {
              ticketId,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        });
        if (!result.ok) {
          globalCtx.logger.warn("Zoho Desk hand-off ticket failed", {
            code: result.code,
            message: result.message,
          });
        }
        res.status(200).json(result);
      });
    },

    /** Connection test: GET /api/v1/myinfo on the account's own data center. */
    async onValidateAuth(ctx) {
      const current = readConnection(ctx.config, ctx.auth);
      if ("missing" in current) {
        // Before the OAuth flow finishes there is no token yet; nothing to check.
        if (!ctx.auth.get()) return true;
        throw new Error(current.missing);
      }
      try {
        await checkConnection(current);
        return true;
      } catch (error) {
        ctx.logger.warn("Zoho Desk connection check failed", { deskUrl: current.deskUrl });
        throw error;
      }
    },

    async onStart(ctx) {
      orgState = { config: ctx.config, auth: ctx.auth };
      const current = readConnection(ctx.config, ctx.auth);
      if ("missing" in current) {
        ctx.logger.info(`Zoho Desk: ${current.missing} MCP not started.`);
        return;
      }

      await ctx.mcp.startLocalStdio({
        id: "zoho-desk-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        // Read before every call: the 1-hour access token changes while the worker runs.
        env: () => {
          const live = readConnection(ctx.config, ctx.auth);
          if ("missing" in live) throw new Error(live.missing);
          const env: Record<string, string> = {
            ZOHO_DESK_URL: live.deskUrl,
            ZOHO_DESK_ACCESS_TOKEN: live.accessToken,
          };
          if (live.orgId) env.ZOHO_DESK_ORG_ID = live.orgId;
          const defaultDepartment = ctx.config.getOptional<string>("defaultDepartment")?.trim();
          if (defaultDepartment) env.ZOHO_DESK_DEFAULT_DEPARTMENT = defaultDepartment;
          return env;
        },
      });
      ctx.logger.info("Zoho Desk MCP server started", { deskUrl: current.deskUrl });
    },

    // The platform restarts the MCP server on config changes; the routes read config live.
    async onConfigUpdate(ctx) {
      ctx.logger.info("Zoho Desk plugin config updated");
    },

    // The platform stops the MCP server (and its child process).
    async onDisable(ctx) {
      orgState = null;
      ctx.logger.info("Zoho Desk plugin disabled", { orgId: ctx.org.id });
    },
  };
});
