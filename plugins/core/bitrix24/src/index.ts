/**
 * Bitrix24 CRM Plugin
 *
 * Connects a Bitrix24 portal (cloud on any domain: .com, .com.br, .eu, .de…,
 * or a self-hosted "box" install) through an inbound webhook the customer
 * creates in Bitrix24 with the CRM permission. The webhook URL carries the
 * portal host, the employee id and the secret code; it is stored encrypted and
 * never logged. Egress is allowed to the host in that URL only.
 *
 * Spawns a local Node MCP server (./mcp/index.js) with playbook-step tools:
 * recognise a customer, capture a lead, update a contact, open or move a deal,
 * add a timeline comment and schedule a follow-up activity.
 *
 * REST docs: https://apidocs.bitrix24.com/ (classic `/rest/<user>/<code>/<method>`
 * calls; they work on cloud and self-hosted portals alongside REST 3.0).
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { parseWebhookUrl, redactWebhook } from "./webhook.js";

const INVALID_URL =
  "That is not a Bitrix24 inbound webhook URL. It looks like " +
  "https://yourcompany.bitrix24.com/rest/1/abc123xyz/ (copy it from Developer resources → " +
  "Other → Inbound webhook in Bitrix24).";

interface Bitrix24Reply {
  result?: unknown;
  error?: string;
  error_description?: string;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Bitrix24",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Bitrix24 plugin");

    ctx.register.config({
      webhookUrl: {
        type: "string",
        label: "Inbound webhook URL",
        description:
          "In Bitrix24 open Developer resources → Other → Inbound webhook, give it the CRM " +
          "(crm) permission and copy the URL, e.g. https://yourcompany.bitrix24.com/rest/1/abc123xyz/. " +
          "It contains a secret and is stored encrypted.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "bitrix24-webhook",
      label: "Bitrix24 inbound webhook",
      configField: "webhookUrl",
    });
  },

  async onValidateAuth(ctx) {
    const raw = ctx.config.getOptional<string>("webhookUrl");
    const webhook = parseWebhookUrl(raw);
    if (!webhook) throw new Error(INVALID_URL);

    let response: Response;
    try {
      // Lists deal pipelines: needs the crm scope and read access to deals,
      // which every tool relies on. https://apidocs.bitrix24.com/api-reference/crm/universal/category/crm-category-list.html
      response = await fetch(`${webhook.baseUrl}/crm.category.list`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ entityTypeId: 2 }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      const message = redactWebhook(
        error instanceof Error ? error.message : String(error),
        raw,
      );
      ctx.logger.error("Bitrix24 portal unreachable", { host: webhook.host, error: message });
      throw new Error(
        `Could not reach the Bitrix24 portal at ${webhook.host}. Check the webhook URL.`,
      );
    }

    let body: Bitrix24Reply = {};
    try {
      body = (await response.json()) as Bitrix24Reply;
    } catch {
      // Not JSON: handled by the status checks below.
    }
    if (response.ok && body.result !== undefined) {
      ctx.logger.info("Bitrix24 webhook validated", { host: webhook.host });
      return true;
    }

    const code = String(body.error || "").toUpperCase();
    ctx.logger.error("Bitrix24 webhook validation failed", {
      host: webhook.host,
      status: response.status,
      error: code,
    });
    if (code === "INSUFFICIENT_SCOPE" || code === "ERROR_METHOD_NOT_FOUND") {
      throw new Error(
        "The webhook works but has no CRM permission. Edit it in Bitrix24, tick CRM (crm), save and try again.",
      );
    }
    if (response.status === 401 || code === "NO_AUTH_FOUND" || code === "INVALID_CREDENTIALS") {
      throw new Error(
        "Bitrix24 rejected the webhook (wrong, deleted or expired). Create a new inbound webhook and paste its URL.",
      );
    }
    if (code === "ACCESS_DENIED" || response.status === 403) {
      throw new Error(
        "The employee who created the webhook cannot read deals. Create the webhook as a CRM administrator.",
      );
    }
    if (response.status === 404) {
      throw new Error(
        `No Bitrix24 REST API at ${webhook.host}. Check the portal address in the webhook URL.`,
      );
    }
    throw new Error(`Bitrix24 answered with HTTP ${response.status}. Try again in a minute.`);
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Bitrix24 webhook not configured; MCP tools are not available yet.");
      return;
    }
    const webhook = parseWebhookUrl(ctx.config.getOptional<string>("webhookUrl"));
    if (!webhook) {
      ctx.logger.warn("Bitrix24 webhook URL is missing or malformed; MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "bitrix24-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { BITRIX24_WEBHOOK_URL: webhook.baseUrl },
    });
    ctx.logger.info("Bitrix24 MCP server started", { host: webhook.host });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with the new env; no state is held here.
    ctx.logger.info("Bitrix24 plugin config updated");
  },

  async onDisable(ctx) {
    // The platform stops the MCP server; nothing else is open.
    ctx.logger.info("Bitrix24 plugin disabled", { orgId: ctx.org.id });
  },
}));
