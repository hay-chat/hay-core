/**
 * Frenet plugin — Brazilian shipping gateway: freight quotes across the
 * merchant's carriers, multi-carrier tracking, the account's carriers and
 * services, and CEP address lookup. Read-only.
 *
 * Each merchant connects their own Frenet account with the API token from the
 * Frenet panel. A local Node MCP server (./mcp) calls the Frenet REST API with
 * it in a `token` header.
 *
 * TODO: creating orders and labels, cancelling labels and the tracking webhook
 * are not covered.
 *
 * @see https://docs.frenet.com.br/reference/calculateshippingquote
 * @see https://docs.frenet.com.br/reference/trackorder
 * @see https://docs.frenet.com.br/reference/getshippinginfo
 * @see https://docs.frenet.com.br/reference/getaddressbycep
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import { mcpEnv, readOriginCep, readToken } from "./connection.js";

const API_HOST = "https://api.frenet.com.br";
const VALIDATE_TIMEOUT_MS = 15000;

export default defineHayPlugin((globalCtx) => ({
  name: "Frenet",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Frenet plugin");

    ctx.register.config({
      token: {
        type: "string",
        label: "API token",
        description:
          "Your Frenet access token. Find it in the Frenet panel (painel.frenet.com.br) under " +
          "Dados cadastrais → Chave de acesso.",
        required: true,
        encrypted: true,
      },
      originCep: {
        type: "string",
        label: "Origin CEP",
        description:
          "The CEP you ship from. Shipping quotes are calculated from here unless the agent is " +
          "given another one.",
        placeholder: "01310-100",
      },
      staleTrackingDomesticDays: {
        type: "number",
        label: "Stale tracking (days)",
        description:
          "Treat a shipment as stuck when its tracking has not moved for more than this many days.",
        default: 5,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "frenet-token",
      label: "Frenet API token",
      configField: "token",
    });
  },

  /** Connection test: the token is valid when Frenet lists the account's shipping services. */
  async onValidateAuth(ctx) {
    const token = readToken(ctx.config);
    if (!token) throw new Error("The Frenet API token is required.");
    if (readOriginCep(ctx.config) === null) {
      throw new Error("The origin CEP must have 8 digits, e.g. 01310-100.");
    }

    let res: Response;
    try {
      res = await fetch(`${API_HOST}/shipping/info`, {
        headers: { token, Accept: "application/json" },
        signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
      });
    } catch {
      throw new Error("Could not reach Frenet. Try again in a moment.");
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "Frenet rejected the token. Copy it again from the Frenet panel (Dados cadastrais → " +
          "Chave de acesso) and check the account is active.",
      );
    }
    if (res.status === 429) {
      throw new Error("Frenet is limiting requests. Wait a minute and try again.");
    }
    if (!res.ok) {
      throw new Error(`Frenet answered with status ${res.status}. Try again in a moment.`);
    }

    // TODO(verify): whether Frenet answers a wrong token with 401 or with a 200
    // carrying only `Message`; a body without the services list is refused.
    type ShippingInfo = { Message?: unknown; ShippingSeviceAvailableArray?: unknown };
    const body = (await res.json().catch(() => null)) as ShippingInfo | null;
    if (!Array.isArray(body?.ShippingSeviceAvailableArray)) {
      const said = typeof body?.Message === "string" ? body.Message.trim().slice(0, 200) : "";
      throw new Error(
        `Frenet did not accept the token${said ? `: ${said}` : ""}. Copy it again from the ` +
          "Frenet panel.",
      );
    }
    return true;
  },

  async onStart(ctx) {
    if (!readToken(ctx.config)) {
      ctx.logger.info("Frenet: API token not configured yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "frenet-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: mcpEnv(ctx.config),
    });
    ctx.logger.info("Frenet MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the stdio MCP server with fresh env; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Frenet plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Frenet plugin disabled", { orgId: ctx.org.id });
  },
}));
