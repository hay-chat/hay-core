/**
 * PagBank (PagSeguro) plugin — a payment provider on the Hay.chat
 * payment_provider contract (@hay/plugin-sdk/payment-provider), next to
 * Mercado Pago and Pagar.me.
 *
 * The agent can find the charge behind a store order (Pix, boleto or card),
 * resend an unpaid Pix code or boleto after the shopper's email or phone
 * matches the customer on the PagBank order, refund within what was paid
 * (held for approval as a `refund`) and report refund status.
 *
 * Auth: the merchant's PagBank token, sent as `Authorization: Bearer <token>`.
 * PagBank also offers Connect (OAuth2 authorization code), but its token
 * exchange (POST /oauth2/token) takes the application credentials as
 * X_CLIENT_ID / X_CLIENT_SECRET headers plus the application owner's own
 * Bearer token, which core's generic OAuth exchange does not send. Until core
 * supports that, the merchant pastes a token (payment-provider rule 8: OAuth
 * wherever the provider offers it in a form Hay.chat can run).
 *
 * Sandbox and production tokens only work on their own host
 * (sandbox.api.pagseguro.com / api.pagseguro.com); the `sandbox` field picks it.
 *
 * @see https://developer.pagbank.com.br/docs/token-de-autenticacao
 * @see https://developer.pagbank.com.br/docs/ambientes-disponiveis
 * @see https://developer.pagbank.com.br/reference/obter-access-token
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const PRODUCTION_HOST = "https://api.pagseguro.com";
const SANDBOX_HOST = "https://sandbox.api.pagseguro.com";
/** A well-formed order id that cannot exist: a 404 proves the token was accepted. */
const PROBE_ORDER_ID = "ORDE_00000000-0000-0000-0000-000000000000";

interface ConfigReader {
  getOptional<T>(key: string): T | undefined;
}

function tokenOf(config: ConfigReader): string | null {
  const token = config.getOptional<string>("token");
  if (typeof token !== "string") return null;
  // People paste "Bearer <token>" from the docs; keep only the token.
  const trimmed = token.trim().replace(/^Bearer\s+/i, "");
  return trimmed || null;
}

function sandboxOf(config: ConfigReader): boolean {
  const value = config.getOptional<boolean | string>("sandbox");
  return value === true || value === "true";
}

export default defineHayPlugin((globalCtx) => ({
  name: "PagBank",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing PagBank plugin");

    ctx.register.config({
      token: {
        type: "string",
        label: "PagBank token",
        description:
          "Your PagBank authentication token. In your PagBank account (desktop) go to Vendas → " +
          "Integrações → Gerar Token. For a sandbox account, copy it from the Tokens tab of the " +
          "PagBank developer portal.",
        required: true,
        encrypted: true,
      },
      sandbox: {
        type: "boolean",
        label: "Sandbox account",
        description:
          "Turn on to connect a PagBank sandbox account (token from the developer portal). " +
          "Leave off for your real account.",
        default: false,
        advanced: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "pagbank-token",
      label: "PagBank token",
      configField: "token",
    });
  },

  /** Connection test: ask for an order id that cannot exist with the token on the chosen host. */
  async onValidateAuth(ctx) {
    const token = tokenOf(ctx.config);
    if (!token) throw new Error("Paste your PagBank token first.");
    const sandbox = sandboxOf(ctx.config);

    let res: Response;
    try {
      res = await fetch(`${sandbox ? SANDBOX_HOST : PRODUCTION_HOST}/orders/${PROBE_ORDER_ID}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
    } catch {
      throw new Error("Could not reach PagBank. Try again in a moment.");
    }
    // 404 (or 400 for the id) means PagBank accepted the token and found no such order.
    if (res.ok || res.status === 404 || res.status === 400) return true;
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `PagBank rejected the token. Check that it is a ${sandbox ? "sandbox" : "production"} ` +
          `token${sandbox ? "" : " (turn on Sandbox account for a developer-portal token)"} and ` +
          "that it has not been replaced by a newer one.",
      );
    }
    if (res.status === 429) {
      throw new Error("PagBank is limiting requests. Wait a minute and try again.");
    }
    throw new Error(`Could not reach PagBank (HTTP ${res.status}). Try again in a moment.`);
  },

  async onStart(ctx) {
    const token = tokenOf(ctx.config);
    if (!token || !ctx.auth.get()) {
      ctx.logger.info("PagBank: no token yet, MCP not started.");
      return;
    }
    await ctx.mcp.startLocalStdio({
      id: "pagbank-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { PAGBANK_TOKEN: token, PAGBANK_SANDBOX: sandboxOf(ctx.config) ? "true" : "false" },
    });
    ctx.logger.info("PagBank MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("PagBank plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("PagBank plugin disabled", { orgId: ctx.org.id });
  },
}));
