/**
 * ActiveCampaign Plugin
 *
 * Connects an ActiveCampaign account so the agent can look up the customer's
 * contact (lists, tags, custom fields, deals), update their details, add or
 * remove tags, subscribe or unsubscribe them from lists, leave notes, record
 * custom events (when event tracking is configured) and open or move deals.
 *
 * Spawns a local Node MCP server (./mcp/index.js) whose tools are playbook
 * steps, not endpoints. It calls the ActiveCampaign API v3 on the account's
 * own host (https://<account>.api-us1.com/api/3) with the `Api-Token` header.
 * Docs: https://developers.activecampaign.com/reference/authentication
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_HOST_SUFFIX = ".api-us1.com";

/**
 * The account's API origin from what the merchant pasted: the API URL from
 * Settings → Developer ("https://acme.api-us1.com", with or without /api/3) or
 * just the account name ("acme"). Mirrors the egress rule in package.json
 * (`fromConfig: apiUrl, suffix: .api-us1.com`), so the key only ever goes to
 * an ActiveCampaign API host.
 */
export function apiOrigin(value: string | undefined): string {
  const raw = (value ?? "").trim().toLowerCase();
  if (!raw) throw new Error("Enter your ActiveCampaign API URL (Settings → Developer).");
  if (/^[a-z0-9][a-z0-9-]*$/.test(raw)) return `https://${raw}${API_HOST_SUFFIX}`;
  let host: string;
  try {
    host = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    throw new Error(
      `"${value}" is not a URL. Copy the API URL from ActiveCampaign → Settings → Developer.`,
    );
  }
  if (!host.endsWith(API_HOST_SUFFIX)) {
    throw new Error(
      `"${value}" is not an ActiveCampaign API URL. Copy the URL shown under Settings → Developer ` +
        `(it looks like https://youraccount${API_HOST_SUFFIX}), not your login address.`,
    );
  }
  return `https://${host}`;
}

export default defineHayPlugin((globalCtx) => ({
  name: "ActiveCampaign",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing ActiveCampaign plugin");

    ctx.register.config({
      apiUrl: {
        type: "string",
        label: "API URL",
        description:
          "Your account's API URL, from ActiveCampaign → Settings → Developer, e.g. https://youraccount.api-us1.com.",
        required: true,
        encrypted: false,
      },
      apiKey: {
        type: "string",
        label: "API Key",
        description:
          "The API key shown on the same Developer page. It acts as that user, so use a user allowed to edit contacts, lists, tags and deals. Stored encrypted.",
        required: true,
        encrypted: true,
      },
      eventTrackingAccountId: {
        type: "string",
        label: "Event tracking account ID",
        description:
          "Optional. The account ID (actid) shown under Settings → Tracking → Event Tracking API. Set it with the event key to let the assistant record custom events.",
        required: false,
        encrypted: false,
      },
      eventTrackingKey: {
        type: "string",
        label: "Event tracking key",
        description:
          "Optional. The event key from Settings → Tracking → Event Tracking. Stored encrypted.",
        required: false,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "activecampaign-apikey",
      label: "ActiveCampaign API Key",
      configField: "apiKey",
    });

    ctx.register.setup({
      steps: [
        { id: "account", kind: "fields", fields: ["apiUrl", "apiKey"] },
        {
          id: "events",
          kind: "fields",
          fields: ["eventTrackingAccountId", "eventTrackingKey"],
          optional: true,
        },
        { id: "verify", kind: "verify" },
      ],
    });
  },

  async onValidateAuth(ctx) {
    const apiKey = ctx.config.getOptional<string>("apiKey");
    if (!apiKey) throw new Error("The ActiveCampaign API key is required");
    const origin = apiOrigin(ctx.config.getOptional<string>("apiUrl"));

    let response: Response;
    try {
      response = await fetch(`${origin}/api/3/users/me`, {
        headers: { "Api-Token": apiKey, Accept: "application/json" },
      });
    } catch {
      throw new Error(`Could not reach ${origin}. Check the API URL in Settings → Developer.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        "ActiveCampaign rejected the API key. Copy it again from Settings → Developer.",
      );
    }
    if (response.status === 404) {
      throw new Error(`No ActiveCampaign account answers at ${origin}. Check the API URL.`);
    }
    if (!response.ok) {
      throw new Error(`ActiveCampaign answered HTTP ${response.status}. Try again in a moment.`);
    }
    ctx.logger.info("ActiveCampaign credentials validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info(
        "ActiveCampaign not connected; MCP tools unavailable until the API key is set.",
      );
      return;
    }
    const apiKey = ctx.config.getOptional<string>("apiKey");
    let origin: string;
    try {
      origin = apiOrigin(ctx.config.getOptional<string>("apiUrl"));
    } catch (error) {
      ctx.logger.warn("ActiveCampaign API URL missing or invalid; MCP server not started.", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!apiKey) {
      ctx.logger.warn("ActiveCampaign API key missing; MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "activecampaign-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        ACTIVECAMPAIGN_API_URL: origin,
        ACTIVECAMPAIGN_API_KEY: apiKey,
        ACTIVECAMPAIGN_EVENT_ACCOUNT_ID:
          ctx.config.getOptional<string>("eventTrackingAccountId") ?? "",
        ACTIVECAMPAIGN_EVENT_KEY: ctx.config.getOptional<string>("eventTrackingKey") ?? "",
      },
    });
    ctx.logger.info("ActiveCampaign MCP server started", { orgId: ctx.org.id });
  },

  // startLocalStdio servers are restarted by the platform on config change.
  async onConfigUpdate(ctx) {
    ctx.logger.info("ActiveCampaign plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("ActiveCampaign plugin disabled", { orgId: ctx.org.id });
  },
}));
