/**
 * Movidesk Plugin
 *
 * Connects a Movidesk (Zenvia) help desk with the account's API key and the
 * email of the agent Hay.chat writes as, so the agent can find a customer and
 * their recent tickets, read a ticket's public history, open a ticket for the
 * team, add a public reply and an internal note (see mcp/index.js). It also
 * answers core's hand-off ticket routes (`tickets` capability) when nobody on
 * the team is available.
 *
 * The API key travels as the `token` query parameter, so it is never logged:
 * log lines carry no URL and errors are redacted (src/movidesk.ts, mcp/lib/client.js).
 *
 * Docs: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
 */

import {
  defineHayPlugin,
  TICKET_CREATE_ROUTE,
  TICKET_FORM_ROUTE,
  type TicketCreateRequest,
} from "@hay/plugin-sdk";
import { resolveAgent, type MovideskConnection, type MovideskCredentials } from "./movidesk.js";
import { createTicket, readTicketForm } from "./tickets.js";

const NOT_CONNECTED = { ok: false, code: "NOT_CONNECTED", message: "Movidesk is not connected" };

type ConfigReader = { getOptional: <T = unknown>(key: string) => T | undefined };

function credentialsFrom(config: ConfigReader): MovideskCredentials | null {
  const token = config.getOptional<string>("token")?.trim();
  const agentEmail = config.getOptional<string>("agentEmail")?.trim().toLowerCase();
  return token && agentEmail ? { token, agentEmail } : null;
}

export default defineHayPlugin((globalCtx) => {
  /** Set by onStart for this org's worker once the agent is resolved. */
  let connection: MovideskConnection | null = null;

  return {
    name: "Movidesk",

    onInitialize(ctx) {
      ctx.register.config({
        token: {
          type: "string",
          label: "API key",
          description:
            "Your Movidesk API key: Configurações → Conta → Parâmetros → Ambiente → " +
            '"Gerar nova chave". Generating a new key disables the old one. Stored encrypted.',
          required: true,
          encrypted: true,
        },
        agentEmail: {
          type: "string",
          label: "Agent email",
          description:
            "Email of the Movidesk agent Hay.chat opens tickets and writes replies as, e.g. a " +
            '"Hay.chat" agent created for it.',
          required: true,
          encrypted: false,
        },
      });

      ctx.register.auth.apiKey({
        id: "movidesk-apikey",
        label: "Movidesk API key",
        configField: "token",
      });

      // Hand-off tickets (core-only routes): the prefill form and raising a ticket
      // when nobody on the team can take a conversation.
      ctx.register.route("POST", TICKET_FORM_ROUTE, async (_req, res) => {
        res.status(200).json(connection ? readTicketForm() : NOT_CONNECTED);
      });
      ctx.register.route("POST", TICKET_CREATE_ROUTE, async (req, res) => {
        if (!connection) {
          res.status(200).json(NOT_CONNECTED);
          return;
        }
        const result = await createTicket(connection, req.body as TicketCreateRequest);
        if (!result.ok) {
          globalCtx.logger.warn("Movidesk hand-off ticket failed", {
            code: result.code,
            message: result.message,
          });
        }
        res.status(200).json(result);
      });
    },

    async onValidateAuth(ctx) {
      const creds = credentialsFrom(ctx.config);
      if (!creds) throw new Error("The Movidesk API key and agent email are both required.");
      const result = await resolveAgent(creds);
      if ("problem" in result) {
        ctx.logger.warn("Movidesk credential check failed");
        throw new Error(result.problem);
      }
      ctx.logger.info("Movidesk credentials validated");
      return true;
    },

    async onStart(ctx) {
      const creds = credentialsFrom(ctx.config);
      if (!ctx.auth.get() || !creds) {
        ctx.logger.info(
          "Movidesk is not configured yet: add the API key and agent email in the plugin settings.",
        );
        return;
      }
      const result = await resolveAgent(creds);
      if ("problem" in result) {
        ctx.logger.warn("Movidesk could not start", { reason: result.problem });
        return;
      }
      connection = { token: creds.token, agentId: result.agentId };

      await ctx.mcp.startLocalStdio({
        id: "movidesk-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        env: {
          MOVIDESK_TOKEN: creds.token,
          MOVIDESK_AGENT_ID: result.agentId,
        },
      });
      ctx.logger.info("Movidesk MCP server started");
    },

    async onConfigUpdate(ctx) {
      // The platform restarts the worker's MCP server with the new env; drop the
      // hand-off connection until the new agent is resolved.
      const creds = credentialsFrom(ctx.config);
      const result = creds ? await resolveAgent(creds) : null;
      connection =
        creds && result && "agentId" in result
          ? { token: creds.token, agentId: result.agentId }
          : null;
      ctx.logger.info("Movidesk plugin config updated");
    },

    async onDisable(ctx) {
      connection = null;
      ctx.logger.info("Movidesk plugin disabled", { orgId: ctx.org.id });
    },
  };
});
