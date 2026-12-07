/**
 * monday.com Plugin
 *
 * Lets the Hay agent find items on the monday.com boards the business allows
 * (a support request by ticket number, a lead by email), read an item with its
 * latest updates, and, on boards marked writable, create an item (support
 * request, lead, bug report), add an update (comment) and change a status.
 *
 * Spawns a local Node MCP server (./mcp/index.js) over the monday.com GraphQL
 * API (https://api.monday.com/v2, `API-Version` header pinned in the settings).
 *
 * monday.com also hosts an MCP server (https://mcp.monday.com/mcp, OAuth). It
 * is not used: it exposes 60+ tools (boards, docs, automations, deletes) whose
 * list monday changes without notice (beta), it cannot be limited to the
 * boards the business picked, and it cannot limit items to the verified
 * customer in the conversation.
 *
 * @see https://developer.monday.com/api-reference/docs/basics
 * @see https://developer.monday.com/apps/docs/oauth-2-1
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  authorizationHeader,
  defaultAuthMode,
  getAuthMode,
  parseBoardRefs,
  readConnection,
  type Connection,
} from "./connection.js";

const API_URL = "https://api.monday.com/v2";
const DEFAULT_API_VERSION = "2026-10";
const VALIDATE_TIMEOUT_MS = 15000;

interface GraphqlBody<T> {
  data?: T;
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
}

/** One validation call: a constant document, values only in variables. */
async function graphql<T>(
  connection: Connection,
  apiVersion: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: authorizationHeader(connection),
        "API-Version": apiVersion,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach monday.com: ${message}`);
  }
  if (response.status === 401) {
    throw new Error(
      connection.mode === "oauth"
        ? "monday.com rejected the connection. Connect again."
        : "monday.com rejected the API token. Copy it again from your profile picture → Developers → API token.",
    );
  }
  const body = (await response.json().catch(() => null)) as GraphqlBody<T> | null;
  const error = body?.errors?.[0];
  if (error) {
    throw new Error(
      `monday.com refused the check: ${error.message ?? error.extensions?.code ?? "unknown error"}`,
    );
  }
  if (!response.ok || !body?.data) {
    throw new Error(`monday.com answered with status ${response.status}. Try again later.`);
  }
  return body.data;
}

const ME = "query Me { me { id name account { name slug } } }";
const BOARDS_BY_ID =
  "query Boards($ids: [ID!]) { boards(ids: $ids, limit: 100) { id name state } }";
const BOARD_NAMES =
  "query BoardNames($page: Int!) { boards(limit: 100, page: $page, state: active) { id name } }";

const norm = (s: string) => s.trim().toLowerCase();

/** Board entries the connected user cannot see, as sentences. */
async function boardProblems(
  connection: Connection,
  apiVersion: string,
  raw: string,
): Promise<string[]> {
  const refs = parseBoardRefs(raw);
  const problems: string[] = [];
  const ids = refs.flatMap((r) => (r.id ? [r.id] : []));
  if (ids.length) {
    const data = await graphql<{ boards: Array<{ id: string; state: string }> }>(
      connection,
      apiVersion,
      BOARDS_BY_ID,
      { ids },
    );
    const active = new Set(
      data.boards.filter((b) => b.state === "active").map((b) => String(b.id)),
    );
    for (const ref of refs) {
      if (ref.id && !active.has(ref.id)) problems.push(`"${ref.raw}" (not visible or archived)`);
    }
  }
  const named = refs.filter((r) => r.name);
  if (named.length) {
    const boards: Array<{ id: string; name: string }> = [];
    for (let page = 1; page <= 5; page += 1) {
      const data = await graphql<{ boards: Array<{ id: string; name: string }> }>(
        connection,
        apiVersion,
        BOARD_NAMES,
        { page },
      );
      boards.push(...data.boards);
      if (data.boards.length < 100) break;
    }
    for (const ref of named) {
      const count = boards.filter((b) => norm(b.name) === norm(ref.name ?? "")).length;
      if (count !== 1) {
        problems.push(
          `"${ref.raw}" (${count ? "several boards have this name; paste its link" : "no such board"})`,
        );
      }
    }
  }
  return problems;
}

export default defineHayPlugin((globalCtx) => ({
  name: "monday.com",

  onInitialize(ctx) {
    ctx.register.config({
      authMode: {
        type: "string",
        label: "Connection mode",
        description:
          "Connect with monday.com: approve Hay.chat in your monday.com account. API token: paste " +
          "a personal API token.",
        options: [
          { label: "Connect with monday.com (recommended)", value: "oauth" },
          { label: "API token", value: "token" },
        ],
        default: defaultAuthMode(),
      },
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (MONDAY_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "MONDAY_CLIENT_ID",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (MONDAY_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "MONDAY_CLIENT_SECRET",
        showWhen: { field: "authMode", equals: "oauth" },
      },
      apiToken: {
        type: "string",
        label: "API token",
        description:
          "In monday.com click your profile picture → Developers → API token → Show, and copy it. " +
          "The assistant acts as you and sees the boards you can see.",
        // Required in token mode only; onValidateAuth enforces it there.
        required: false,
        encrypted: true,
        showWhen: { field: "authMode", equals: "token" },
      },
      readBoards: {
        type: "string",
        label: "Boards the assistant may read",
        description:
          "One per line: paste the board's link from your browser (…/boards/1234567890), its id or " +
          "its exact name. The assistant cannot see any other board.",
        placeholder: "https://your-team.monday.com/boards/1234567890",
        required: true,
      },
      writeBoards: {
        type: "string",
        label: "Boards the assistant may change",
        description:
          "Boards where the assistant may create items, add updates and change statuses, in the " +
          "same format. Leave empty to keep monday.com read-only. These are readable too.",
        required: false,
      },
      customerEmailColumn: {
        type: "string",
        label: "Customer email column",
        description:
          'Title of the column that holds the customer\'s email, e.g. "Email". On boards that have ' +
          "it, the assistant only shows or changes the items of the customer it verified in the " +
          "conversation.",
        placeholder: "Email",
        required: false,
      },
      hiddenColumns: {
        type: "string",
        label: "Hidden columns",
        description:
          "Column titles the assistant never reads, searches or changes, separated by commas, e.g. " +
          '"Internal notes, Deal value".',
        required: false,
      },
      apiVersion: {
        type: "string",
        label: "API version",
        description:
          "monday.com API version sent with every call. Change only when Hay.chat support asks.",
        default: DEFAULT_API_VERSION,
        required: false,
        advanced: true,
      },
    });

    // Hay.chat's monday.com app (OAuth 2.1, PKCE, rotating refresh tokens).
    // Scopes: https://auth.monday.com/.well-known/oauth-authorization-server
    ctx.register.auth.oauth2({
      id: "monday-oauth",
      label: "Connect with monday.com",
      authorizationUrl: "https://auth.monday.com/oauth2/authorize",
      tokenUrl: "https://auth.monday.com/oauth_ms/oauth/token",
      scopes: ["me:read", "boards:read", "boards:write", "updates:read", "updates:write"],
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.auth.apiKey({
      id: "monday-token",
      label: "monday.com API token",
      configField: "apiToken",
    });

    globalCtx.logger.info("monday.com plugin config and auth registered");
  },

  /** Connection test: `me`, then every listed board must be visible to the connected user. */
  async onValidateAuth(ctx) {
    const mode = getAuthMode(ctx.config);
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      // Before the OAuth flow finishes there is no token yet; nothing to check.
      if (mode === "oauth" && !ctx.auth.get()) return true;
      throw new Error(connection.missing);
    }
    const apiVersion = ctx.config.getOptional<string>("apiVersion")?.trim() || DEFAULT_API_VERSION;

    await graphql(connection, apiVersion, ME, {});
    const boards = [
      ctx.config.getOptional<string>("readBoards") ?? "",
      ctx.config.getOptional<string>("writeBoards") ?? "",
    ].join("\n");
    const problems = await boardProblems(connection, apiVersion, boards);
    if (problems.length) {
      throw new Error(
        `The connection works, but these boards were not found: ${problems.join(", ")}. Check the ` +
          "link and that the connected user can open the board.",
      );
    }
    ctx.logger.info("monday.com connection validated", { mode });
    return true;
  },

  async onStart(ctx) {
    const connection = readConnection(ctx.config, ctx.auth);
    if ("missing" in connection) {
      ctx.logger.info(`monday.com: ${connection.missing} MCP not started.`);
      return;
    }
    const readBoards = ctx.config.getOptional<string>("readBoards")?.trim();
    if (!readBoards) {
      ctx.logger.warn("monday.com board list missing; MCP server not started.");
      return;
    }

    const settings: Record<string, string> = {
      MONDAY_API_VERSION:
        ctx.config.getOptional<string>("apiVersion")?.trim() || DEFAULT_API_VERSION,
      MONDAY_READ_BOARDS: readBoards,
      MONDAY_WRITE_BOARDS: ctx.config.getOptional<string>("writeBoards") ?? "",
      MONDAY_CUSTOMER_EMAIL_COLUMN: ctx.config.getOptional<string>("customerEmailColumn") ?? "",
      MONDAY_HIDDEN_COLUMNS: ctx.config.getOptional<string>("hiddenColumns") ?? "",
    };

    await ctx.mcp.startLocalStdio({
      id: "monday-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the OAuth access token changes while the worker runs.
      env: () => {
        const current = readConnection(ctx.config, ctx.auth);
        if ("missing" in current) {
          throw new Error("monday.com is not connected. Connect it again in the plugin settings.");
        }
        return current.mode === "oauth"
          ? { ...settings, MONDAY_ACCESS_TOKEN: current.accessToken }
          : { ...settings, MONDAY_API_TOKEN: current.apiToken };
      },
    });
    ctx.logger.info("monday.com MCP server started", { orgId: ctx.org.id, mode: connection.mode });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("monday.com plugin config updated");
  },

  // The platform stops the MCP server; nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("monday.com plugin disabled", { orgId: ctx.org.id });
  },
}));
