/**
 * Freshdesk Plugin
 *
 * Connects a Freshdesk helpdesk with an agent API key + the account subdomain,
 * so the agent can find a customer and their recent tickets, open a ticket for
 * the team, add private notes, reply, assign, change status/priority/tags and
 * search the help center (see mcp/index.js). It also answers core's hand-off
 * ticket routes (`tickets` capability) when nobody on the team is available.
 *
 * Docs: https://developers.freshdesk.com/api/
 */

import {
  defineHayPlugin,
  TICKET_CREATE_ROUTE,
  TICKET_FORM_ROUTE,
  type TicketCreateRequest,
} from "@hay/plugin-sdk";
import { checkCredentials, normalizeSubdomain, type FreshdeskCredentials } from "./freshdesk.js";
import { createTicket, readTicketForm } from "./tickets.js";

const NOT_CONNECTED = { ok: false, code: "NOT_CONNECTED", message: "Freshdesk is not connected" };

type ConfigReader = { getOptional: <T = unknown>(key: string) => T | undefined };

function credentialsFrom(config: ConfigReader): FreshdeskCredentials | null {
  const subdomain = normalizeSubdomain(config.getOptional<string>("subdomain"));
  const apiKey = config.getOptional<string>("apiKey")?.trim();
  return subdomain && apiKey ? { subdomain, apiKey } : null;
}

export default defineHayPlugin((globalCtx) => {
  /** Set by onStart for this org's worker once credentials are configured. */
  let credentials: FreshdeskCredentials | null = null;

  return {
    name: "Freshdesk",

    onInitialize(ctx) {
      ctx.register.config({
        subdomain: {
          type: "string",
          label: "Freshdesk subdomain",
          description:
            'Your helpdesk address, e.g. "acme" for acme.freshdesk.com (the full address also works).',
          required: true,
          encrypted: false,
        },
        apiKey: {
          type: "string",
          label: "API key",
          description:
            "The API key of the Freshdesk agent Hay.chat acts as: click the agent's avatar → " +
            "Profile settings → View API key. Stored encrypted.",
          required: true,
          encrypted: true,
        },
      });

      ctx.register.auth.apiKey({
        id: "freshdesk-apikey",
        label: "Freshdesk API key",
        configField: "apiKey",
      });

      // Hand-off tickets (core-only routes): the prefill form and raising a ticket
      // when nobody on the team can take a conversation.
      ctx.register.route("POST", TICKET_FORM_ROUTE, async (_req, res) => {
        res.status(200).json(credentials ? await readTicketForm(credentials) : NOT_CONNECTED);
      });
      ctx.register.route("POST", TICKET_CREATE_ROUTE, async (req, res) => {
        if (!credentials) {
          res.status(200).json(NOT_CONNECTED);
          return;
        }
        const result = await createTicket(
          credentials,
          req.body as TicketCreateRequest,
          (ticketId, error) => {
            globalCtx.logger.warn("Freshdesk hand-off note failed; the ticket has no summary", {
              ticketId,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
        if (!result.ok) {
          globalCtx.logger.warn("Freshdesk hand-off ticket failed", {
            code: result.code,
            message: result.message,
          });
        }
        res.status(200).json(result);
      });
    },

    async onValidateAuth(ctx) {
      const subdomainInput = ctx.config.getOptional<string>("subdomain");
      const creds = credentialsFrom(ctx.config);
      if (!creds) {
        if (subdomainInput && !normalizeSubdomain(subdomainInput)) {
          throw new Error(
            'That is not a Freshdesk subdomain. Use the part before .freshdesk.com, e.g. "acme".',
          );
        }
        throw new Error("The Freshdesk subdomain and API key are both required.");
      }
      const problem = await checkCredentials(creds);
      if (problem) {
        ctx.logger.warn("Freshdesk credential check failed", { subdomain: creds.subdomain });
        throw new Error(problem);
      }
      ctx.logger.info("Freshdesk credentials validated", { subdomain: creds.subdomain });
      return true;
    },

    async onStart(ctx) {
      const creds = credentialsFrom(ctx.config);
      if (!ctx.auth.get() || !creds) {
        ctx.logger.info(
          "Freshdesk is not configured yet: add the subdomain and API key in the plugin settings.",
        );
        return;
      }
      credentials = creds;

      await ctx.mcp.startLocalStdio({
        id: "freshdesk-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        env: {
          FRESHDESK_SUBDOMAIN: creds.subdomain,
          FRESHDESK_API_KEY: creds.apiKey,
        },
      });
      ctx.logger.info("Freshdesk MCP server started", { subdomain: creds.subdomain });
    },

    async onConfigUpdate(ctx) {
      // The platform restarts the MCP server with the new env; refresh the
      // credentials the hand-off routes use.
      credentials = credentialsFrom(ctx.config);
      ctx.logger.info("Freshdesk plugin config updated");
    },

    async onDisable(ctx) {
      credentials = null;
      ctx.logger.info("Freshdesk plugin disabled", { orgId: ctx.org.id });
    },
  };
});
