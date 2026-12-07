/**
 * Intelipost plugin — Brazilian shipping management platform (TMS): track a
 * shipment by tracking code or order number, and quote freight to a CEP with the
 * merchant's Intelipost shipping rules. Read-only.
 *
 * Each merchant connects their own Intelipost account with the API key
 * Intelipost issues. A local Node MCP server (./mcp) calls the Intelipost REST
 * API with it in an `api-key` header.
 *
 * TODO: creating or cancelling shipment orders, labels and the status webhook
 * are not covered.
 *
 * @see https://docs.intelipost.com.br/docs/tms-embarcador/ZG9jOjMwNzcxNTMy-api-endpoint-e-autenticacao
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { mcpEnv, readApiKey, readOriginCep } from "./connection.js";

const API_BASE = "https://api.intelipost.com.br/api/v1";
const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Intelipost",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Intelipost plugin");

    ctx.register.config({
      apiKey: {
        type: "string",
        label: "API key",
        description:
          "Your Intelipost API key (api-key). Intelipost support or your account manager issues it.",
        required: true,
        encrypted: true,
      },
      originCep: {
        type: "string",
        label: "Origin CEP",
        description:
          "The CEP you ship from (your warehouse). Freight quotes start here unless the agent " +
          "is given another one.",
        placeholder: "04012-080",
      },
      staleTrackingDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a shipped parcel as stuck when its tracking has not moved for more than this " +
          "many days.",
        default: 5,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "intelipost-api-key",
      label: "Intelipost API key",
      configField: "apiKey",
    });
  },

  /** Connection test: the key is valid when Intelipost lists the account's delivery methods. */
  async onValidateAuth(ctx) {
    const apiKey = readApiKey(ctx.config);
    if (!apiKey) throw new Error("The Intelipost API key is required.");
    if (readOriginCep(ctx.config) === null) {
      throw new Error("The origin CEP must have 8 digits, e.g. 04012-080.");
    }

    let res: Response;
    try {
      res = await fetch(`${API_BASE}/info`, {
        headers: { "api-key": apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch {
      throw new Error("Could not reach Intelipost. Try again in a moment.");
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Intelipost rejected the API key. Copy it again, or ask Intelipost support to confirm " +
          "it is active for the API.",
      );
    }
    if (res.status === 429) {
      throw new Error("Intelipost is limiting requests. Wait a minute and try again.");
    }
    if (!res.ok) {
      throw new Error(`Intelipost answered with status ${res.status}. Try again in a moment.`);
    }

    type Info = { status?: unknown; messages?: Array<{ text?: unknown }> };
    const body = (await res.json().catch(() => null)) as Info | null;
    if (String(body?.status ?? "").toUpperCase() !== "OK") {
      const said = (body?.messages ?? [])
        .map((m) => (typeof m?.text === "string" ? m.text.trim() : ""))
        .filter(Boolean)
        .join(" ")
        .slice(0, 200);
      throw new Error(`Intelipost did not accept the API key${said ? `: ${said}` : ""}.`);
    }
    return true;
  },

  async onStart(ctx) {
    if (!readApiKey(ctx.config)) {
      ctx.logger.info("Intelipost: API key not configured yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "intelipost-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: mcpEnv(ctx.config),
    });
    ctx.logger.info("Intelipost MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the stdio MCP server with fresh env; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Intelipost plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Intelipost plugin disabled", { orgId: ctx.org.id });
  },
}));
