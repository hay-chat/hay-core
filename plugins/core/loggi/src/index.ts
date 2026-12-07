/**
 * Loggi plugin — Brazilian carrier: track a parcel by its tracking code
 * (status, history, expected delivery) and quote Loggi shipping to an
 * address. Read-only.
 *
 * Auth follows Loggi's integrator model: Hay.chat holds one set of Loggi
 * integrator credentials (OAuth2 client credentials, LOGGI_CLIENT_ID /
 * LOGGI_CLIENT_SECRET on the server) and each merchant gives the integration
 * code Loggi issues them. Loggi asks integrators never to collect a merchant's
 * own client_id / client_secret. The local MCP server (./mcp) fetches the
 * short-lived access token itself, caches it in memory and never logs it.
 *
 * TODO: creating shipments and labels, updating or cancelling packages, the
 * tracking webhook and Loggi Pontos are not covered.
 *
 * @see https://docs.api.loggi.com/reference/authenticatev2
 * @see https://docs.api.loggi.com/reference/createintegratorcompany
 * @see https://docs.api.loggi.com/reference/trackpackagetrackingcode
 * @see https://docs.api.loggi.com/reference/quote
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { mcpEnv, readOriginCep, readSettings, verifyConnection } from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "Loggi",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Loggi plugin");

    ctx.register.config({
      integrationCode: {
        type: "string",
        label: "Integration code",
        description:
          "The code Loggi gives you to link your Loggi account to Hay.chat. Ask Loggi support " +
          "(ajuda.loggi.com) for the integration code for Hay.chat. Never paste your own " +
          "Loggi client ID or secret here.",
        required: true,
        encrypted: true,
      },
      originCep: {
        type: "string",
        label: "Ship-from CEP",
        description: "The CEP you ship from. Needed for shipping quotes.",
        placeholder: "01310-100",
      },
      originStreet: {
        type: "string",
        label: "Ship-from street",
        description: "The street of the address you ship from, e.g. Avenida Paulista, 1578.",
      },
      originCity: {
        type: "string",
        label: "Ship-from city",
        description: "The city you ship from.",
      },
      originState: {
        type: "string",
        label: "Ship-from state",
        description: "The state you ship from, as the two-letter UF, e.g. SP.",
        placeholder: "SP",
      },
      staleTrackingDomesticDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a parcel as stuck when its tracking has not moved for more than this many days.",
        default: 5,
        advanced: true,
      },
      clientId: {
        type: "string",
        label: "Integrator client ID",
        description:
          "Hay.chat's Loggi integrator client ID. Set by the Hay.chat server " +
          "(LOGGI_CLIENT_ID); only self-hosted installations with their own Loggi integrator " +
          "account fill this in.",
        required: false,
        advanced: true,
        env: "LOGGI_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "Integrator client secret",
        description:
          "Hay.chat's Loggi integrator client secret. Set by the Hay.chat server " +
          "(LOGGI_CLIENT_SECRET).",
        required: false,
        encrypted: true,
        advanced: true,
        env: "LOGGI_CLIENT_SECRET",
      },
    });

    ctx.register.auth.apiKey({
      id: "loggi-integration-code",
      label: "Loggi integration code",
      configField: "integrationCode",
    });
  },

  /** Connection test: integrator token, then the integrator ↔ company handshake. */
  async onValidateAuth(ctx) {
    if (readOriginCep(ctx.config) === null) {
      throw new Error("The ship-from CEP must have 8 digits, e.g. 01310-100.");
    }
    await verifyConnection(readSettings(ctx.config));
    return true;
  },

  async onStart(ctx) {
    const settings = readSettings(ctx.config);
    if (!settings.integrationCode || !settings.clientId || !settings.clientSecret) {
      ctx.logger.info("Loggi: integration code or integrator credentials missing, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "loggi-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: mcpEnv(ctx.config),
    });
    ctx.logger.info("Loggi MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the stdio MCP server with fresh env; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Loggi plugin config updated");
  },

  // The platform stops the MCP server. The Loggi integration is not switched
  // off here: this hook also runs when an idle worker is stopped.
  async onDisable(ctx) {
    ctx.logger.info("Loggi plugin disabled", { orgId: ctx.org.id });
  },
}));
