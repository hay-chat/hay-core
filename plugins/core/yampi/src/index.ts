/**
 * Yampi Plugin: Brazilian checkout and store platform.
 *
 * Connects a Yampi store with the merchant's API credentials (User-Token +
 * User-Secret-Key, from Perfil → Credenciais de API in the Yampi admin) and the
 * store alias that every API path carries (https://api.dooki.com.br/v2/{alias}).
 * The agent can then find a customer's orders by number, email or CPF/CNPJ,
 * explain Pix / boleto / card payment status, track deliveries, recover
 * abandoned carts, cancel or re-address undispatched orders, refund a card
 * payment in full, and answer product and stock questions.
 *
 * Why not OAuth: Yampi's OAuth 2.0 (PKCE, 10-minute access tokens) is only
 * available to apps published in the Yampi App Store. Until Hay.chat has such
 * an app, the documented route for a merchant's own integration is the user
 * token pair. The credentials do not expire, but Yampi renews them whenever
 * the user's password changes.
 *
 * Spawns the local Node MCP server in ./mcp, which calls the Yampi REST API.
 *
 * @see https://docs.yampi.com.br/auth/auth-user-token
 * @see https://docs.yampi.com.br/api-reference/introduction
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_HOST = "https://api.dooki.com.br";

interface YampiCredentials {
  alias: string;
  userToken: string;
  userSecretKey: string;
}

/** Accept "minha-loja", " Minha-Loja " or a pasted admin URL ending in the alias. */
function normalizeAlias(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim().toLowerCase().replace(/\/+$/, "");
  if (!value) return undefined;
  const last = value.split("/").pop() ?? value;
  return last || undefined;
}

function readCredentials(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): YampiCredentials | null {
  const alias = normalizeAlias(config.getOptional<string>("storeAlias"));
  const userToken = config.getOptional<string>("userToken")?.trim();
  const userSecretKey = config.getOptional<string>("userSecretKey")?.trim();
  if (!alias || !userToken || !userSecretKey) return null;
  return { alias, userToken, userSecretKey };
}

function headers(creds: YampiCredentials): Record<string, string> {
  return {
    "User-Token": creds.userToken,
    "User-Secret-Key": creds.userSecretKey,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

interface AuthMe {
  data?: { merchants?: { data?: Array<{ alias?: string; name?: string }> } };
}

/** Thrown with a message the merchant can act on. */
class YampiSetupError extends Error {}

async function validate(creds: YampiCredentials): Promise<void> {
  // 1. The credentials, and which stores this user can reach.
  const me = await fetch(`${API_HOST}/v2/auth/me`, { method: "POST", headers: headers(creds) });
  if (me.status === 401 || me.status === 403) {
    throw new YampiSetupError(
      "Yampi rejected the User-Token / User-Secret-Key. Copy them again from Perfil → " +
        "Credenciais de API (they change whenever the user's password changes).",
    );
  }
  if (!me.ok)
    throw new YampiSetupError(`Yampi answered HTTP ${me.status} when checking the credentials.`);
  const body = (await me.json()) as AuthMe;
  const merchants = body.data?.merchants?.data ?? [];
  const aliases = merchants.map((m) => m.alias).filter((a): a is string => Boolean(a));
  if (aliases.length && !aliases.includes(creds.alias)) {
    throw new YampiSetupError(
      `This Yampi user has no store with the alias "${creds.alias}". ` +
        `Stores on this account: ${aliases.join(", ")}.`,
    );
  }

  // 2. The store's orders, the scope every tool needs.
  const orders = await fetch(`${API_HOST}/v2/${encodeURIComponent(creds.alias)}/orders?limit=1`, {
    method: "GET",
    headers: headers(creds),
  });
  if (orders.status === 401 || orders.status === 403) {
    throw new YampiSetupError(
      `This Yampi user cannot read the orders of "${creds.alias}". Use the credentials of the ` +
        "store owner or of a user with access to orders, customers and products.",
    );
  }
  if (orders.status === 404) {
    throw new YampiSetupError(`No Yampi store with the alias "${creds.alias}". Check the alias.`);
  }
  if (!orders.ok) {
    throw new YampiSetupError(
      `Yampi answered HTTP ${orders.status} when reading the store's orders.`,
    );
  }
}

export default defineHayPlugin((globalCtx) => ({
  name: "Yampi",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Yampi plugin");

    ctx.register.config({
      storeAlias: {
        type: "string",
        label: "Store alias",
        description:
          "The short identifier of your store in Yampi (e.g. minha-loja). If you are not " +
          "sure, fill in the credentials and verify: Hay lists the aliases this user can reach.",
        placeholder: "minha-loja",
        required: true,
      },
      userToken: {
        type: "string",
        label: "User Token",
        description:
          "In the Yampi admin, open Perfil → Credenciais de API and copy the User Token. " +
          "Treated as a secret.",
        required: true,
        encrypted: true,
      },
      userSecretKey: {
        type: "string",
        label: "User Secret Key",
        description:
          "From the same page (Perfil → Credenciais de API), the User Secret Key. Treated as a secret.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "yampi-user-token",
      label: "Yampi API credentials",
      configField: "userToken",
    });
  },

  async onValidateAuth(ctx) {
    const creds = readCredentials(ctx.config);
    if (!creds) throw new Error("Store alias, User Token and User Secret Key are required.");
    try {
      await validate(creds);
      ctx.logger.info("Yampi credentials validated", { alias: creds.alias });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error("Failed to validate Yampi credentials", { error: message });
      if (error instanceof YampiSetupError) throw error;
      throw new Error(`Could not reach Yampi: ${message}`);
    }
  },

  async onStart(ctx) {
    ctx.logger.info("Starting Yampi plugin for org", { orgId: ctx.org.id });
    const creds = readCredentials(ctx.config);
    if (!ctx.auth.get() || !creds) {
      ctx.logger.info(
        "Yampi credentials not configured: plugin enabled but MCP tools are not available. " +
          "Add the store alias, User Token and User Secret Key in the plugin settings.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "yampi-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        YAMPI_ALIAS: creds.alias,
        YAMPI_USER_TOKEN: creds.userToken,
        YAMPI_USER_SECRET_KEY: creds.userSecretKey,
      },
    });
    ctx.logger.info("Yampi MCP server started");
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with the new env after this hook.
    ctx.logger.info("Yampi plugin config updated");
  },

  async onDisable(ctx) {
    // The platform stops the MCP server on disable; nothing else is held open.
    ctx.logger.info("Yampi plugin disabled for org", { orgId: ctx.org.id });
  },
}));
