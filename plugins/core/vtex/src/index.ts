import { defineHayPlugin } from "@hay/plugin-sdk";
import { ENVIRONMENTS, checkAccountName, vtexBaseUrl } from "./host.js";

/**
 * VTEX Plugin
 *
 * Connects a VTEX store so the agent can find a customer's orders (order
 * number, email or CPF/CNPJ), read invoices and tracking, start a
 * cancellation, log a note on the order and answer product and stock
 * questions. One tool per support step (see README.md), not one per endpoint.
 *
 * Auth is a VTEX application key + token pair, sent as the
 * X-VTEX-API-AppKey / X-VTEX-API-AppToken headers:
 * https://developers.vtex.com/docs/guides/api-authentication-using-api-keys
 *
 * Spawns a local Node MCP server (./mcp/index.js) that calls the VTEX REST APIs.
 */

type ConfigReader = { getOptional: <T = unknown>(key: string) => T | undefined };

/** Per-store stale-tracking thresholds → MCP env (the MCP falls back to 5/10 days). */
function staleTrackingEnv(config: ConfigReader): Record<string, string> {
  const env: Record<string, string> = {};
  const domestic = config.getOptional<number | string>("staleTrackingDomesticDays");
  const international = config.getOptional<number | string>("staleTrackingInternationalDays");
  if (domestic !== undefined && domestic !== null && domestic !== "") {
    env.STALE_TRACKING_DOMESTIC_DAYS = String(domestic);
  }
  if (international !== undefined && international !== null && international !== "") {
    env.STALE_TRACKING_INTERNATIONAL_DAYS = String(international);
  }
  return env;
}

/** Why the round-trip failed, in words the merchant can act on. */
function validationError(status: number): string {
  if (status === 401) {
    return "VTEX rejected the app key or app token. Copy both again from Account settings → API Keys in your VTEX admin.";
  }
  if (status === 403) {
    return 'The app key works, but its role cannot read orders. Add the OMS resources "View order" and "List Orders" to the key\'s role in License Manager (see the VTEX page in the Hay.chat docs).';
  }
  if (status === 404) {
    return "VTEX has no store at that address. Check the account name and the environment.";
  }
  return `VTEX answered HTTP ${status}. Try again in a moment.`;
}

export default defineHayPlugin((globalCtx) => ({
  name: "VTEX",

  onInitialize(ctx) {
    ctx.register.config({
      accountName: {
        type: "string",
        label: "Account name",
        description:
          "Your VTEX account name: the first part of your admin address, e.g. mystore for mystore.myvtex.com.",
        placeholder: "mystore",
        required: true,
      },
      appKey: {
        type: "string",
        label: "App key",
        description:
          "API key created in your VTEX admin (Account settings → API Keys, called Application Keys in older admins), e.g. vtexappkey-mystore-ABCDEF.",
        required: true,
      },
      appToken: {
        type: "string",
        label: "App token",
        description: "The token shown once when the key is generated.",
        required: true,
        encrypted: true,
      },
      environment: {
        type: "string",
        label: "API host",
        description:
          "Which VTEX address to call. Keep vtexcommercestable unless VTEX support told you otherwise.",
        default: "vtexcommercestable",
        options: [
          { label: "{account}.vtexcommercestable.com.br", value: "vtexcommercestable" },
          { label: "{account}.myvtex.com", value: "myvtex" },
        ],
        advanced: true,
      },
      staleTrackingDomesticDays: {
        type: "number",
        label: "Stale tracking: domestic (days)",
        description:
          "Treat a domestic shipment as stuck when its tracking has not moved for more than this many days.",
        default: 5,
        advanced: true,
      },
      staleTrackingInternationalDays: {
        type: "number",
        label: "Stale tracking: international (days)",
        description:
          "Treat an international shipment as stuck when its tracking has not moved for more than this many days.",
        default: 10,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "vtex-app-key",
      label: "VTEX app key and token",
      configField: "appToken",
    });

    globalCtx.logger.info("VTEX plugin config and auth registered");
  },

  async onValidateAuth(ctx) {
    const checked = checkAccountName(ctx.config.getOptional<string>("accountName"));
    if ("error" in checked) throw new Error(checked.error);
    const appKey = ctx.config.getOptional<string>("appKey")?.trim();
    const appToken = ctx.config.getOptional<string>("appToken")?.trim();
    if (!appKey || !appToken) throw new Error("Enter both the app key and the app token.");
    const environment = ctx.config.getOptional<string>("environment");
    if (environment && !(ENVIRONMENTS as readonly string[]).includes(environment)) {
      throw new Error(`Unknown API host "${environment}".`);
    }
    const baseUrl = vtexBaseUrl(checked.account, environment);

    // OMS List orders: the cheapest call that proves the key can read orders.
    // https://developers.vtex.com/docs/api-reference/orders-api#get-/api/oms/pvt/orders
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/oms/pvt/orders?per_page=1`, {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-VTEX-API-AppKey": appKey,
          "X-VTEX-API-AppToken": appToken,
        },
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      ctx.logger.error("VTEX validation request failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error(
        `Could not reach ${new URL(baseUrl).host}. Check the account name and the API host.`,
      );
    }
    if (!response.ok) {
      ctx.logger.error("VTEX credentials rejected", { status: response.status });
      throw new Error(validationError(response.status));
    }
    ctx.logger.info("VTEX credentials validated");
    return true;
  },

  async onStart(ctx) {
    const checked = checkAccountName(ctx.config.getOptional<string>("accountName"));
    const appKey = ctx.config.getOptional<string>("appKey")?.trim();
    const appToken = ctx.config.getOptional<string>("appToken")?.trim();
    if ("error" in checked || !appKey || !appToken) {
      ctx.logger.info(
        "VTEX is not configured (account name, app key or app token missing or invalid); tools are unavailable until it is.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "vtex-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        VTEX_BASE_URL: vtexBaseUrl(checked.account, ctx.config.getOptional<string>("environment")),
        VTEX_APP_KEY: appKey,
        VTEX_APP_TOKEN: appToken,
        ...staleTrackingEnv(ctx.config),
      },
    });
    ctx.logger.info("VTEX MCP server started", { orgId: ctx.org.id });
  },

  async onDisable(ctx) {
    // The SDK stops the MCP server; this plugin holds no other state.
    ctx.logger.info("VTEX plugin disabled", { orgId: ctx.org.id });
  },
}));
