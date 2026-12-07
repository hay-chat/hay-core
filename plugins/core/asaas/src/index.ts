/**
 * Asaas plugin — Brazilian billing (Pix, boleto, card, subscriptions) on the
 * Hay.chat payment_provider contract (@hay/plugin-sdk/payment-provider).
 *
 * The agent can find a customer by CPF/CNPJ and see their open charges and
 * subscriptions, send the second copy (segunda via) of an unpaid boleto or Pix
 * after the customer's email or phone matches, create a new charge, refund
 * within what was paid (held for approval as a `refund`) and report refund
 * status honestly.
 *
 * Auth: Asaas has no OAuth for merchants, so each business pastes its own API
 * key (sent in the `access_token` header). Sandbox and production keys only
 * work on their own host ($aact_hmlg_… on api-sandbox.asaas.com, $aact_prod_…
 * on api.asaas.com); the `sandbox` field picks the host.
 *
 * @see https://docs.asaas.com/docs/authentication-2
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const PRODUCTION_HOST = "https://api.asaas.com";
const SANDBOX_HOST = "https://api-sandbox.asaas.com";
const USER_AGENT = "asaas-support-connector/1.0";

interface ConfigReader {
  getOptional<T>(key: string): T | undefined;
}

function apiKeyOf(config: ConfigReader): string | null {
  const key = config.getOptional<string>("apiKey");
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

function sandboxOf(config: ConfigReader): boolean {
  const value = config.getOptional<boolean | string>("sandbox");
  return value === true || value === "true";
}

/** The environment a key belongs to, from its documented prefix; null when unknown. */
function keyEnvironment(key: string): "sandbox" | "production" | null {
  if (key.startsWith("$aact_hmlg_")) return "sandbox";
  if (key.startsWith("$aact_prod_")) return "production";
  return null;
}

/** Asaas error bodies are `{ errors: [{ code, description }] }`. */
async function asaasMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { errors?: Array<{ description?: unknown }> };
    return Array.isArray(body.errors)
      ? body.errors
          .map((e) => (typeof e?.description === "string" ? e.description : ""))
          .filter(Boolean)
          .join(" ")
          .slice(0, 300)
      : "";
  } catch {
    return "";
  }
}

export default defineHayPlugin((globalCtx) => ({
  name: "Asaas",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Asaas plugin");

    ctx.register.config({
      apiKey: {
        type: "string",
        label: "API key",
        description:
          "Your Asaas API key. In Asaas go to Integrações → Chaves de API and create a key; it " +
          "starts with $aact_prod_ (or $aact_hmlg_ for a sandbox account).",
        required: true,
        encrypted: true,
      },
      sandbox: {
        type: "boolean",
        label: "Sandbox account",
        description:
          "Turn on to connect an Asaas sandbox account (test key starting with $aact_hmlg_). " +
          "Leave off for your real account.",
        default: false,
      },
    });

    ctx.register.auth.apiKey({
      id: "asaas-apikey",
      label: "Asaas API key",
      configField: "apiKey",
    });
  },

  /** Connection test: list one customer with the key on the chosen environment. */
  async onValidateAuth(ctx) {
    const key = apiKeyOf(ctx.config);
    if (!key) throw new Error("Enter your Asaas API key.");
    const sandbox = sandboxOf(ctx.config);
    const keyEnv = keyEnvironment(key);
    if (keyEnv === "sandbox" && !sandbox) {
      throw new Error("This is a sandbox key ($aact_hmlg_). Turn on Sandbox account, or use your production key.");
    }
    if (keyEnv === "production" && sandbox) {
      throw new Error("This is a production key ($aact_prod_). Turn off Sandbox account, or use a sandbox key.");
    }

    let res: Response;
    try {
      res = await fetch(`${sandbox ? SANDBOX_HOST : PRODUCTION_HOST}/v3/customers?limit=1`, {
        headers: { access_token: key, Accept: "application/json", "User-Agent": USER_AGENT },
      });
    } catch {
      throw new Error("Could not reach Asaas. Try again in a moment.");
    }
    if (res.ok) return true;
    if (res.status === 401) {
      throw new Error(
        `Asaas rejected the API key. Check that it is a ${sandbox ? "sandbox" : "production"} key ` +
          "and that it has not been revoked.",
      );
    }
    if (res.status === 403) {
      throw new Error(
        "The API key does not have permission to read customers. Give it read access to " +
          "customers and payments in Asaas.",
      );
    }
    if (res.status === 429) {
      throw new Error("Asaas is limiting requests. Wait a minute and try again.");
    }
    const said = await asaasMessage(res);
    throw new Error(
      `Could not reach Asaas (HTTP ${res.status})${said ? `: ${said}` : ""}. Try again in a moment.`,
    );
  },

  async onStart(ctx) {
    const key = apiKeyOf(ctx.config);
    if (!key || !ctx.auth.get()) {
      ctx.logger.info("Asaas: API key not configured yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "asaas-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { ASAAS_API_KEY: key, ASAAS_SANDBOX: sandboxOf(ctx.config) ? "true" : "false" },
    });
    ctx.logger.info("Asaas MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Asaas plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Asaas plugin disabled", { orgId: ctx.org.id });
  },
}));
