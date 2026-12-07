/**
 * Hotmart Plugin
 *
 * Connects a Hotmart producer account (courses, e-books, memberships and other
 * digital products) to the Hay agent, so it can answer buyers: find their
 * purchases and explain the status, resend a boleto, refund within the
 * guarantee period, show, cancel or reactivate subscriptions, and check their
 * access and progress in the Members Area (Hotmart Club).
 *
 * Spawns a local Node MCP server (./mcp/index.js) whose tools are playbook
 * steps, not Hotmart endpoints (see mcp/index.js).
 *
 * Auth: OAuth2 client credentials with the producer's own developer
 * credential (Tools → Developer Credentials: client ID, client secret and a
 * "Basic" token). There is no redirect flow, so the three values are config
 * fields and the MCP server exchanges them for a bearer token itself.
 * @see https://developers.hotmart.com/docs/en/start/app-auth/
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const TOKEN_URL = "https://api-sec-vlc.hotmart.com/security/oauth/token";
const PRODUCTION_URL = "https://developers.hotmart.com";
const SANDBOX_URL = "https://sandbox.hotmart.com";

interface HotmartCredentials {
  clientId: string;
  clientSecret: string;
  basicToken: string;
}

type ConfigReader = { getOptional<T>(key: string): T | undefined };

function credentialsOf(config: ConfigReader): HotmartCredentials | null {
  const clientId = config.getOptional<string>("clientId")?.trim();
  const clientSecret = config.getOptional<string>("clientSecret")?.trim();
  // Hotmart shows the token as "Basic xyz…"; accept it with or without the prefix.
  const basicToken = config
    .getOptional<string>("basicToken")
    ?.trim()
    .replace(/^basic\s+/i, "");
  if (!clientId || !clientSecret || !basicToken) return null;
  return { clientId, clientSecret, basicToken };
}

export default defineHayPlugin((globalCtx) => ({
  name: "Hotmart",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Hotmart plugin");

    ctx.register.config({
      clientId: {
        type: "string",
        label: "Client ID",
        description:
          "From Hotmart: Tools → Developer Credentials → Create credential. Copy the Client ID.",
        required: true,
        encrypted: false,
      },
      clientSecret: {
        type: "string",
        label: "Client Secret",
        description: "The Client Secret of the same Hotmart credential. Stored encrypted.",
        required: true,
        encrypted: true,
      },
      basicToken: {
        type: "string",
        label: "Basic token",
        description:
          "The Basic token of the same Hotmart credential (with or without the word Basic). Stored encrypted.",
        required: true,
        encrypted: true,
      },
      clubSubdomains: {
        type: "string",
        label: "Members Area courses",
        description:
          "Subdomains of your courses in the Hotmart Members Area, separated by commas (e.g. " +
          "my-course for my-course.club.hotmart.com). Needed to check students' access and " +
          "progress; leave empty if you do not use the Members Area.",
        required: false,
        encrypted: false,
      },
      sandbox: {
        type: "boolean",
        label: "Sandbox credential",
        description:
          "Turn on only when the credential was created with the Sandbox type, to test with " +
          "Hotmart's fictional data.",
        required: false,
        encrypted: false,
        advanced: true,
      },
    });

    // No register.auth.basic()/clientCredentials() exists in the SDK: the
    // credential lives in config fields and the apiKey descriptor points at the
    // secret (its presence gates startup).
    ctx.register.auth.apiKey({
      id: "hotmart-credential",
      label: "Hotmart developer credential",
      configField: "clientSecret",
    });
  },

  async onValidateAuth(ctx) {
    const creds = credentialsOf(ctx.config);
    if (!creds) {
      throw new Error("Client ID, Client Secret and Basic token are all required");
    }

    const tokenUrl = new URL(TOKEN_URL);
    tokenUrl.searchParams.set("grant_type", "client_credentials");
    tokenUrl.searchParams.set("client_id", creds.clientId);
    tokenUrl.searchParams.set("client_secret", creds.clientSecret);
    const tokenRes = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${creds.basicToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
    if (tokenRes.status === 400 || tokenRes.status === 401 || tokenRes.status === 403) {
      throw new Error(
        "Hotmart rejected the credential. Check the Client ID, Client Secret and Basic token " +
          "(all three from the same credential).",
      );
    }
    if (!tokenRes.ok) {
      throw new Error(`Could not reach Hotmart (HTTP ${tokenRes.status}). Try again in a moment.`);
    }
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token?: string };
    if (!accessToken) throw new Error("Hotmart returned no access token. Try again in a moment.");

    const sandbox = ctx.config.getOptional<boolean>("sandbox") === true;
    const probe = new URL(`${sandbox ? SANDBOX_URL : PRODUCTION_URL}/payments/api/v1/sales/history`);
    probe.searchParams.set("max_results", "1");
    const res = await fetch(probe, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        sandbox
          ? "Hotmart refused the sales history: is this a Sandbox credential? Turn Sandbox off for a production credential."
          : "Hotmart refused the sales history: is this a Sandbox credential? Turn on Sandbox in Advanced settings.",
      );
    }
    if (!res.ok) {
      throw new Error(`Hotmart answered HTTP ${res.status}. Try again in a moment.`);
    }
    ctx.logger.info("Hotmart credential validated");
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Hotmart not connected yet, MCP server not started.");
      return;
    }
    const creds = credentialsOf(ctx.config);
    if (!creds) {
      ctx.logger.warn("Hotmart credential incomplete, MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "hotmart-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        HOTMART_CLIENT_ID: creds.clientId,
        HOTMART_CLIENT_SECRET: creds.clientSecret,
        HOTMART_BASIC_TOKEN: creds.basicToken,
        HOTMART_SANDBOX: ctx.config.getOptional<boolean>("sandbox") === true ? "true" : "false",
        HOTMART_CLUB_SUBDOMAINS: ctx.config.getOptional<string>("clubSubdomains") ?? "",
      },
    });
    ctx.logger.info("Hotmart MCP server started", { orgId: ctx.org.id });
  },

  async onConfigUpdate(ctx) {
    // The platform restarts the stdio MCP server with fresh env after this hook.
    ctx.logger.info("Hotmart plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Hotmart plugin disabled", { orgId: ctx.org.id });
  },
}));
