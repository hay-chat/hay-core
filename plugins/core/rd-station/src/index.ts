/**
 * RD Station Plugin
 *
 * Connects RD Station Marketing (contacts, tags, lifecycle stage, conversions)
 * and RD Station CRM (contacts, deals, notes, tasks) so the agent can look a
 * customer up, capture a lead from the chat, keep the contact's fields and tags
 * current, open a deal and leave the sales team a note or a follow-up task.
 *
 * Spawns a local Node MCP server (./mcp/index.js). Each product is optional: the
 * server registers only the tools of the products that are connected. How each
 * product authenticates, and why: ./connection.ts.
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  MARKETING_API_URL,
  DEFAULT_CONVERSION_IDENTIFIER,
  checkCrm,
  checkMarketing,
  conversionIdentifier,
  crmToken,
  marketingToken,
} from "./connection.js";

export default defineHayPlugin((globalCtx) => ({
  name: "RD Station",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "RD Station Marketing app client ID",
        description: "Set by the Hay.chat server (RD_STATION_MARKETING_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "RD_STATION_MARKETING_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "RD Station Marketing app client secret",
        description: "Set by the Hay.chat server (RD_STATION_MARKETING_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "RD_STATION_MARKETING_CLIENT_SECRET",
      },
      crmApiToken: {
        type: "string",
        label: "RD Station CRM token",
        description:
          "Only if you use RD Station CRM. In RD Station CRM open your profile and copy the " +
          "token under Token da instância. Deals, notes and tasks are created as this user.",
        required: false,
        encrypted: true,
      },
      conversionIdentifier: {
        type: "string",
        label: "Conversion name",
        description:
          "Name of the conversion leads captured in the chat get in RD Station Marketing. Use it " +
          "in segmentations and automation flows.",
        required: false,
        default: DEFAULT_CONVERSION_IDENTIFIER,
      },
      crmPipeline: {
        type: "string",
        label: "CRM sales pipeline",
        description:
          "Name of the RD Station CRM sales pipeline new deals go to. Empty: your default pipeline. " +
          "Deals start in the pipeline's first stage.",
        required: false,
      },
    });

    // Hay.chat's RD Station Marketing app: core resolves id/secret from the
    // RD_STATION_MARKETING_CLIENT_* server env and sends the registered callback.
    // Authorize: GET /auth/dialog. Code exchange: POST /auth/token with a JSON
    // body (documented). Refresh: core's standard refresh_token grant to the same
    // URL. https://developers.rdstation.com/reference/gerar-code
    ctx.register.auth.oauth2({
      id: "rd-station-marketing-oauth",
      label: "Connect RD Station Marketing",
      authorizationUrl: `${MARKETING_API_URL}/auth/dialog`,
      tokenUrl: `${MARKETING_API_URL}/auth/token`,
      tokenRequestFormat: "json",
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.setup({
      steps: [
        { id: "marketing", kind: "connect", optional: true },
        { id: "crm", kind: "fields", fields: ["crmApiToken"], optional: true },
        { id: "leads", kind: "fields", fields: ["conversionIdentifier", "crmPipeline"], optional: true },
        { id: "verify", kind: "verify" },
      ],
      status({ auth, config }) {
        const marketing = Boolean(marketingToken(auth));
        const crm = Boolean(crmToken(config));
        return {
          state: marketing || crm ? "connected" : "needs_action",
          steps: { marketing: { done: marketing }, crm: { done: crm } },
        };
      },
    });

    globalCtx.logger.info("RD Station plugin config, auth and setup registered");
  },

  /** Check every product that has credentials; nothing to check before either is set. */
  async onValidateAuth(ctx) {
    const marketing = marketingToken(ctx.auth);
    const crm = crmToken(ctx.config);
    if (marketing) await checkMarketing(marketing);
    if (crm) await checkCrm(crm);
    return true;
  },

  async onStart(ctx) {
    const marketing = marketingToken(ctx.auth);
    const crm = crmToken(ctx.config);
    if (!marketing && !crm) {
      ctx.logger.info(
        "RD Station: neither RD Station Marketing is connected nor a CRM token is set. MCP not started.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "rd-station-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: core refreshes the 24-hour Marketing token while the worker runs.
      env: () => {
        const marketingNow = marketingToken(ctx.auth);
        const crmNow = crmToken(ctx.config);
        if (!marketingNow && !crmNow) {
          throw new Error("RD Station is not connected. Connect it again in the plugin settings.");
        }
        const env: Record<string, string> = {
          RD_CONVERSION_IDENTIFIER: conversionIdentifier(ctx.config),
        };
        if (marketingNow) env.RD_MARKETING_ACCESS_TOKEN = marketingNow;
        if (crmNow) env.RD_CRM_API_TOKEN = crmNow;
        const pipeline = ctx.config.getOptional<string>("crmPipeline")?.trim();
        if (pipeline) env.RD_CRM_PIPELINE = pipeline;
        return env;
      },
    });
    ctx.logger.info("RD Station MCP server started", {
      orgId: ctx.org.id,
      marketing: Boolean(marketing),
      crm: Boolean(crm),
    });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("RD Station plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("RD Station plugin disabled", { orgId: ctx.org.id });
  },
}));
