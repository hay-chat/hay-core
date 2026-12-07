/**
 * Google Sheets Plugin
 *
 * Lets the agent look up rows (an order by number, a booking by reference, stock
 * by product), log a request (a lead, a return, a callback) as a new row and
 * change the columns the business allows on a customer's own row, in the tabs the
 * business lists in the settings.
 *
 * Runs the bundled MCP server in ./mcp against the Sheets API v4. Connecting is
 * Google OAuth 2.0 with Hay.chat's Google app (GOOGLE_OAUTH_CLIENT_* on the
 * server, shared with Google Calendar) and only the non-sensitive drive.file
 * scope: Hay.chat creates its own spreadsheet in the merchant's Drive and can open
 * nothing else (see ./connection.ts and README.md).
 *
 * @see https://developers.google.com/workspace/sheets/api/reference/rest
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  AUTHORIZATION_PARAMS,
  AUTHORIZATION_URL,
  OAUTH_SCOPES,
  TOKEN_URL,
  accessTokenOf,
  checkSpreadsheet,
  findOrCreateSpreadsheet,
  spreadsheetIdFrom,
  tabList,
  tabsOfColumnLines,
} from "./connection.js";

/** Config field → env var of the MCP server (see mcp/lib/settings.js). */
const SETTINGS_ENV: Record<string, string> = {
  tabs: "GOOGLE_SHEETS_TABS",
  appendTabs: "GOOGLE_SHEETS_APPEND_TABS",
  writableColumns: "GOOGLE_SHEETS_WRITABLE_COLUMNS",
  ownerColumn: "GOOGLE_SHEETS_OWNER_COLUMN",
  hiddenColumns: "GOOGLE_SHEETS_HIDDEN_COLUMNS",
};

interface ConfigReader {
  getOptional<T>(key: string): T | undefined;
}

/** The configured spreadsheet, or Hay.chat's own (found or created). */
async function resolveSpreadsheet(token: string, config: ConfigReader): Promise<string> {
  const pasted = spreadsheetIdFrom(config.getOptional<string>("spreadsheet"));
  if (pasted) return pasted;
  return (await findOrCreateSpreadsheet(token)).id;
}

function configuredTabs(config: ConfigReader): string[] {
  return [
    ...tabList(config.getOptional("tabs")),
    ...tabList(config.getOptional("appendTabs")),
    ...tabsOfColumnLines(config.getOptional("writableColumns")),
  ];
}

export default defineHayPlugin((globalCtx) => ({
  name: "Google Sheets",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (GOOGLE_OAUTH_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "GOOGLE_OAUTH_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (GOOGLE_OAUTH_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "GOOGLE_OAUTH_CLIENT_SECRET",
      },
      spreadsheet: {
        type: "string",
        label: "Spreadsheet",
        description:
          'Leave empty: Hay.chat creates a spreadsheet called "Hay.chat customer service" in your ' +
          "Google Drive and uses it. Hay.chat can only open spreadsheets it created, so paste a link " +
          "here only to choose between several of them.",
        required: false,
        advanced: true,
      },
      tabs: {
        type: "string",
        label: "Tabs the assistant may read",
        description:
          "Tab names, one per line. The assistant cannot see any other tab. Copy a tab in from " +
          "your own spreadsheet with right-click → Copy to → Existing spreadsheet.",
        required: false,
        default: "Requests",
      },
      appendTabs: {
        type: "string",
        label: "Tabs the assistant may add rows to",
        description:
          "Tabs where the assistant logs requests (leads, returns, callbacks) as new rows, one per " +
          "line. Leave empty so it never adds rows.",
        required: false,
        default: "Requests",
      },
      writableColumns: {
        type: "string",
        label: "Columns the assistant may change",
        description:
          'One line per tab, e.g. "Bookings: Phone, Notes". Only these columns can be changed, and ' +
          "only on the verified customer's own rows. Leave empty so no row is ever changed.",
        required: false,
      },
      ownerColumn: {
        type: "string",
        label: "Customer email column",
        description:
          "Header of the column that holds the customer's email. In tabs that have it, the assistant " +
          "only shows or changes the rows of the customer it verified in the conversation, and fills " +
          "it in with that email on new rows.",
        required: false,
        default: "Email",
      },
      hiddenColumns: {
        type: "string",
        label: "Hidden columns",
        description:
          'Column headers the assistant never reads, searches or fills, separated by commas, e.g. ' +
          '"Internal notes, Cost price, Status".',
        required: false,
      },
    });

    // Hay.chat's Google app: core resolves id/secret from the GOOGLE_OAUTH_CLIENT_*
    // server env, runs the consent flow and refreshes the tokens.
    ctx.register.auth.oauth2({
      id: "google-sheets-oauth",
      label: "Connect with Google",
      authorizationUrl: AUTHORIZATION_URL,
      tokenUrl: TOKEN_URL,
      scopes: OAUTH_SCOPES,
      authorizationParams: AUTHORIZATION_PARAMS,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.setup({
      steps: [
        { id: "connect", kind: "connect" },
        { id: "tabs", kind: "fields", fields: ["tabs", "appendTabs"] },
        {
          id: "access",
          kind: "fields",
          fields: ["ownerColumn", "writableColumns", "hiddenColumns"],
        },
        { id: "verify", kind: "verify" },
      ],
    });

    globalCtx.logger.info("Google Sheets plugin config, auth and setup registered");
  },

  /**
   * Connection test: finds (or creates) Hay.chat's spreadsheet and checks that
   * every tab named in the settings is in it.
   */
  async onValidateAuth(ctx) {
    const token = accessTokenOf(ctx.auth);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;
    try {
      const id = await resolveSpreadsheet(token, ctx.config);
      await checkSpreadsheet(token, id, configuredTabs(ctx.config));
      return true;
    } catch (error) {
      ctx.logger.warn("Google Sheets connection check failed");
      throw error;
    }
  },

  async onStart(ctx) {
    const token = accessTokenOf(ctx.auth);
    if (!token) {
      ctx.logger.info("Google Sheets: not connected yet. Click Connect with Google. MCP not started.");
      return;
    }

    let spreadsheetId: string;
    try {
      spreadsheetId = await resolveSpreadsheet(token, ctx.config);
    } catch (error) {
      ctx.logger.warn("Google Sheets: could not open or create the spreadsheet. MCP not started.", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const settings: Record<string, string> = { GOOGLE_SHEETS_SPREADSHEET_ID: spreadsheetId };
    for (const [field, name] of Object.entries(SETTINGS_ENV)) {
      const value = ctx.config.getOptional<unknown>(field);
      if (value !== undefined && value !== null && value !== "") settings[name] = String(value);
    }

    await ctx.mcp.startLocalStdio({
      id: "google-sheets-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the 1-hour access token changes while the worker runs.
      env: () => {
        const current = accessTokenOf(ctx.auth);
        if (!current) {
          throw new Error("Google Sheets is not connected. Connect it again in the plugin settings.");
        }
        return { ...settings, GOOGLE_SHEETS_ACCESS_TOKEN: current };
      },
    });
    ctx.logger.info("Google Sheets MCP server started", { orgId: ctx.org.id });
  },

  // A config change restarts the worker (and onStart); no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Google Sheets plugin config updated");
  },

  // The platform stops the MCP server (and its child process); nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Google Sheets plugin disabled", { orgId: ctx.org.id });
  },
}));
