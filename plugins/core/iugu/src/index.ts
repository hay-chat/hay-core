/**
 * Iugu plugin — Brazilian billing and subscriptions (invoices paid by Pix,
 * boleto or card) on the Hay.chat payment_provider contract
 * (@hay/plugin-sdk/payment-provider).
 *
 * The agent can find a verified customer's invoices and subscriptions, send the
 * Pix code or boleto of an unpaid invoice to its payer, issue a second copy
 * with a new due date, refund (held for approval as a `refund`) and suspend or
 * remove a subscription (held as a `cancel`).
 *
 * Auth: Iugu has no OAuth for merchants. Each business creates an API token in
 * Alia (Configurações → Integrações via API) and pastes it here; it is sent as
 * HTTP Basic (token as user, empty password). Live and test tokens use the
 * same host.
 *
 * @see https://dev.iugu.com/reference/autenticação
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const API_HOST = "https://api.iugu.com";
const USER_AGENT = "iugu-support-connector/1.0";

interface ConfigReader {
  getOptional<T>(key: string): T | undefined;
}

function apiTokenOf(config: ConfigReader): string | null {
  const token = config.getOptional<string>("apiToken");
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

/** Iugu error bodies are `{ errors: "text" }` or `{ errors: { field: "text" } }`. */
async function iuguMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { errors?: unknown };
    if (typeof body.errors === "string") return body.errors.slice(0, 300);
    if (body.errors && typeof body.errors === "object") {
      return Object.entries(body.errors as Record<string, unknown>)
        .map(([field, msg]) => `${field}: ${String(msg)}`)
        .join("; ")
        .slice(0, 300);
    }
    return "";
  } catch {
    return "";
  }
}

export default defineHayPlugin((globalCtx) => ({
  name: "Iugu",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Iugu plugin");

    ctx.register.config({
      apiToken: {
        type: "string",
        label: "API token",
        description:
          "Your Iugu API token. In Alia go to Configurações → Integrações via API → Novo, choose " +
          "Produção (or Teste for test mode) and copy the token: it is shown only for an hour.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "iugu-apitoken",
      label: "Iugu API token",
      configField: "apiToken",
    });
  },

  /** Connection test: list one customer with the token. */
  async onValidateAuth(ctx) {
    const token = apiTokenOf(ctx.config);
    if (!token) throw new Error("Enter your Iugu API token.");

    let res: Response;
    try {
      res = await fetch(`${API_HOST}/v1/customers?limit=1`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}`,
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error("Could not reach Iugu. Try again in a moment.");
    }
    if (res.ok) return true;
    if (res.status === 401) {
      throw new Error(
        "Iugu rejected the API token. Check that you copied all of it, that it was not revoked, " +
          "and that an account administrator has approved it in Alia.",
      );
    }
    if (res.status === 403) {
      throw new Error("The API token does not have permission to read customers in Iugu.");
    }
    if (res.status === 429) {
      throw new Error("Iugu is limiting requests. Wait a minute and try again.");
    }
    const said = await iuguMessage(res);
    throw new Error(
      `Could not reach Iugu (HTTP ${res.status})${said ? `: ${said}` : ""}. Try again in a moment.`,
    );
  },

  async onStart(ctx) {
    const token = apiTokenOf(ctx.config);
    if (!token || !ctx.auth.get()) {
      ctx.logger.info("Iugu: API token not configured yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "iugu-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { IUGU_API_TOKEN: token },
    });
    ctx.logger.info("Iugu MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Iugu plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Iugu plugin disabled", { orgId: ctx.org.id });
  },
}));
