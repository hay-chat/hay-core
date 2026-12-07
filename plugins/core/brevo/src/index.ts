/**
 * Brevo Plugin (formerly Sendinblue)
 *
 * Connects a Brevo account so the agent can look up the customer's contact
 * (attributes, lists, email/SMS blocklist state), update their attributes, add
 * them to or remove them from a list, honour an email opt-out, open a CRM deal,
 * leave a note and record a custom event.
 *
 * Spawns a local Node MCP server (./mcp/index.js) whose tools are playbook
 * steps, not endpoints. It calls the Brevo API v3 (https://api.brevo.com/v3)
 * with the `api-key` header. Docs: https://developers.brevo.com/docs/authentication
 *
 * Why not Brevo's hosted MCP server (https://mcp.brevo.com/v1/brevo/mcp): its
 * key grants full read/write on the account with no per-key scopes, and its
 * tools cannot know which customer Hay verified for the conversation, so the
 * agent could read or change anyone's contact, lift an email blocklist or merge
 * (delete) contacts. The bundled server enforces those rules in code.
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

export const BREVO_API = "https://api.brevo.com/v3";

/**
 * Check an API key with a real round-trip (GET /v3/account). Resolves with the
 * account's company name, or throws a message the merchant can act on.
 * https://developers.brevo.com/reference/get-account
 */
export async function checkApiKey(
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const key = (apiKey ?? "").trim();
  if (!key) throw new Error("Enter your Brevo API key (Settings → SMTP & API → API keys).");

  let response: Response;
  try {
    response = await fetchImpl(`${BREVO_API}/account`, {
      headers: { "api-key": key, Accept: "application/json" },
    });
  } catch {
    throw new Error("Could not reach Brevo. Try again in a moment.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      "Brevo rejected the API key. Copy a v3 API key (it starts with xkeysib-) from Settings → " +
        "SMTP & API → API keys. If the key is right, Brevo may be blocking Hay's IP address: " +
        "check Security → Authorized IPs.",
    );
  }
  if (!response.ok) {
    throw new Error(`Brevo answered HTTP ${response.status}. Try again in a moment.`);
  }
  const body = (await response.json().catch(() => null)) as { companyName?: unknown } | null;
  return typeof body?.companyName === "string" && body.companyName ? body.companyName : null;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Brevo",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Brevo plugin");

    ctx.register.config({
      apiKey: {
        type: "string",
        label: "API Key",
        description:
          "A Brevo API v3 key from Settings → SMTP & API → API keys (it starts with xkeysib-). Stored encrypted.",
        required: true,
        encrypted: true,
      },
    });

    ctx.register.auth.apiKey({
      id: "brevo-apikey",
      label: "Brevo API Key",
      configField: "apiKey",
    });

    ctx.register.setup({
      steps: [
        { id: "account", kind: "fields", fields: ["apiKey"] },
        { id: "verify", kind: "verify" },
      ],
    });
  },

  async onValidateAuth(ctx) {
    await checkApiKey(ctx.config.getOptional<string>("apiKey"));
    ctx.logger.info("Brevo credentials validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Brevo not connected; MCP tools unavailable until the API key is set.");
      return;
    }
    const apiKey = ctx.config.getOptional<string>("apiKey");
    if (!apiKey) {
      ctx.logger.warn("Brevo API key missing; MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "brevo-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: { BREVO_API_KEY: apiKey },
    });
    ctx.logger.info("Brevo MCP server started", { orgId: ctx.org.id });
  },

  // startLocalStdio servers are restarted by the platform on config change.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Brevo plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Brevo plugin disabled", { orgId: ctx.org.id });
  },
}));
