/**
 * Intercom Plugin (helpdesk connector)
 *
 * Connects an Intercom workspace so the agent can find a customer and their
 * conversations, hand a conversation to the human team with a summary, add
 * internal notes, reply, assign, tag, close/snooze/reopen, and answer from
 * published Help Center articles. Spawns a local Node MCP server (./mcp) over
 * the Intercom REST API.
 *
 * Intercom also hosts an MCP server (mcp.intercom.com), but it is read-only for
 * conversations (no reply, assign, tag, close or create) apart from internal
 * notes, so it cannot run a hand-off. See README.md.
 *
 * Also a hand-off target (`tickets` capability): when nobody in Hay.chat can
 * take a conversation, core asks this plugin to open it in Intercom.
 *
 * @see https://developers.intercom.com/docs/references/rest-api/api.intercom.io
 */

import {
  defineHayPlugin,
  TICKET_CREATE_ROUTE,
  TICKET_FORM_ROUTE,
  type TicketCreateRequest,
} from "@hay/plugin-sdk";
import {
  API_VERSION,
  apiBaseUrl,
  getAuthMode,
  getRegion,
  readAccessToken,
  type Region,
} from "./connection.js";
import { createTicket, readTicketForm, type IntercomCredentials } from "./tickets.js";

const VALIDATE_TIMEOUT_MS = 15000;
const NOT_CONNECTED = { ok: false, code: "NOT_CONNECTED", message: "Intercom is not connected" };

const REGION_HINT =
  "If your Intercom workspace is hosted in Europe or Australia, set Data region in the " +
  "Advanced settings.";

export default defineHayPlugin((globalCtx) => {
  /** Set by onStart for this org's worker once a token is available. */
  let credentials: IntercomCredentials | null = null;

  return {
    name: "Intercom",

    onInitialize(ctx) {
      ctx.register.config({
        authMode: {
          type: "string",
          label: "Connection mode",
          description:
            "Connect with Intercom: approve Hay.chat in your workspace in one click. " +
            "Access token: paste the token of a private app you created in your Intercom Developer Hub.",
          options: [
            { label: "Connect with Intercom (recommended)", value: "oauth" },
            { label: "Access token", value: "token" },
          ],
          default: "oauth",
        },
        clientId: {
          type: "string",
          label: "OAuth client ID",
          description: "Set by the Hay.chat server (INTERCOM_CLIENT_ID). Leave empty.",
          required: false,
          serverOnly: true,
          env: "INTERCOM_CLIENT_ID",
          showWhen: { field: "authMode", equals: "oauth" },
        },
        clientSecret: {
          type: "string",
          label: "OAuth client secret",
          description: "Set by the Hay.chat server (INTERCOM_CLIENT_SECRET). Leave empty.",
          required: false,
          encrypted: true,
          serverOnly: true,
          env: "INTERCOM_CLIENT_SECRET",
          showWhen: { field: "authMode", equals: "oauth" },
        },
        accessToken: {
          type: "string",
          label: "Access token",
          description:
            "Access token of a private app in your Intercom Developer Hub (your app → " +
            "Configure → Authentication).",
          // Required in token mode only; onValidateAuth enforces it there.
          required: false,
          encrypted: true,
          showWhen: { field: "authMode", equals: "token" },
        },
        handoffTeam: {
          type: "string",
          label: "Hand-off team",
          description:
            "Name of the Intercom team that receives conversations the agent hands off, e.g. " +
            "Support. Leave empty to leave them unassigned.",
          required: false,
        },
        region: {
          type: "string",
          label: "Data region",
          description: "Where your Intercom workspace is hosted.",
          options: [
            { label: "United States", value: "us" },
            { label: "Europe", value: "eu" },
            { label: "Australia", value: "au" },
          ],
          default: "us",
          advanced: true,
        },
      });

      // Hay.chat's public Intercom app. Intercom sets permissions on the app in the
      // Developer Hub, not per request, so no scopes are sent. The authorize page is
      // the US one; EU and AU teammates pick their region when they sign in.
      ctx.register.auth.oauth2({
        id: "intercom-oauth",
        label: "Connect with Intercom",
        authorizationUrl: "https://app.intercom.com/oauth",
        tokenUrl: "https://api.intercom.io/auth/eagle/token",
        scopes: [],
        clientId: ctx.config.field("clientId"),
        clientSecret: ctx.config.field("clientSecret"),
      });

      ctx.register.auth.apiKey({
        id: "intercom-token",
        label: "Intercom access token",
        configField: "accessToken",
      });

      // Hand-off tickets (core-only routes): the prefill form and opening a
      // conversation in Intercom when nobody in Hay.chat can take it.
      ctx.register.route("POST", TICKET_FORM_ROUTE, async (_req, res) => {
        res.status(200).json(credentials ? await readTicketForm(credentials) : NOT_CONNECTED);
      });
      ctx.register.route("POST", TICKET_CREATE_ROUTE, async (req, res) => {
        if (!credentials) {
          res.status(200).json(NOT_CONNECTED);
          return;
        }
        const result = await createTicket(
          credentials,
          req.body as TicketCreateRequest,
          fetch,
          (step, message) =>
            globalCtx.logger.warn("Intercom hand-off step failed", { step, message }),
        );
        if (!result.ok) {
          globalCtx.logger.warn("Intercom hand-off failed", {
            code: result.code,
            message: result.message,
          });
        }
        res.status(200).json(result);
      });
    },

    /** Connection test: GET /me, the teammate every write acts as. */
    async onValidateAuth(ctx) {
      const mode = getAuthMode(ctx.config);
      const token = readAccessToken(ctx.config, ctx.auth);
      if (!token) {
        // Before the OAuth flow finishes there is no token yet; nothing to check.
        if (mode === "oauth") return true;
        throw new Error("The Intercom access token is required");
      }
      const region = getRegion(ctx.config);

      let response: Response;
      try {
        response = await fetch(`${apiBaseUrl(region)}/me`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Intercom-Version": API_VERSION,
          },
          signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not reach Intercom: ${message}`);
      }

      if (response.ok) return true;
      ctx.logger.warn("Intercom token validation failed", { status: response.status, region });
      if (response.status === 401) {
        throw new Error(
          mode === "oauth"
            ? `Intercom rejected the connection. Connect again. ${REGION_HINT}`
            : `Intercom rejected the access token. Copy it again from your app's Authentication page. ${REGION_HINT}`,
        );
      }
      if (response.status === 403) {
        throw new Error(
          "The Intercom app is missing a permission. Check its permissions in the Developer Hub (see the Intercom integration docs).",
        );
      }
      throw new Error(`Intercom answered with status ${response.status}. Try again later.`);
    },

    async onStart(ctx) {
      const token = readAccessToken(ctx.config, ctx.auth);
      if (!token) {
        ctx.logger.info(
          getAuthMode(ctx.config) === "oauth"
            ? "Intercom: not connected yet. Click Connect in the plugin settings. MCP not started."
            : "Intercom: access token not configured, MCP not started.",
        );
        return;
      }
      const region: Region = getRegion(ctx.config);
      credentials = { accessToken: token, region };

      const env: Record<string, string> = {
        INTERCOM_ACCESS_TOKEN: token,
        INTERCOM_REGION: region,
      };
      const handoffTeam = ctx.config.getOptional<string>("handoffTeam")?.trim();
      if (handoffTeam) env.INTERCOM_HANDOFF_TEAM = handoffTeam;

      await ctx.mcp.startLocalStdio({
        id: "intercom-mcp",
        command: "node",
        args: ["index.js"],
        cwd: "./mcp",
        env,
      });
      ctx.logger.info("Intercom MCP server started", { orgId: ctx.org.id, region });
    },

    // The platform restarts the MCP server; keep the hand-off routes on the new region/token.
    async onConfigUpdate(ctx) {
      if (!credentials) return;
      const pasted = readAccessToken(ctx.config);
      credentials = {
        accessToken:
          getAuthMode(ctx.config) === "token" && pasted ? pasted : credentials.accessToken,
        region: getRegion(ctx.config),
      };
      ctx.logger.info("Intercom plugin config updated");
    },

    async onDisable(ctx) {
      credentials = null;
      ctx.logger.info("Intercom plugin disabled", { orgId: ctx.org.id });
    },
  };
});
