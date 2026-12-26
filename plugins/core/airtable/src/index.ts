/**
 * Airtable Plugin
 *
 * Lets the Hay agent look up rows (an order by number, a booking by reference,
 * a customer by email), add rows and change fields, only in the Airtable tables
 * the business lists in the settings. Writes only reach tables marked writable.
 *
 * Spawns a local Node MCP server (./mcp/index.js) whose tools are playbook
 * steps; it calls the Airtable Web API with a personal access token.
 * Docs: https://airtable.com/developers/web/api/introduction
 */

import { defineHayPlugin } from "@hay/plugin-sdk";

const AIRTABLE_API = "https://api.airtable.com";

interface AirtableBase {
  id: string;
  name: string;
}
interface AirtableTable {
  id: string;
  name: string;
  fields?: Array<{ name: string }>;
}

const normName = (s: string) => s.trim().toLowerCase();

/**
 * Same entry format as mcp/lib/tables.js parseTableRef (kept in step by hand: the
 * MCP server is plain CommonJS outside this build). Used only to tell the
 * business, when they save the settings, which entries do not resolve.
 */
function parseTableRefs(raw: string): Array<{ base: string | null; table: string; raw: string }> {
  return raw
    .split(/[\n;,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const ids = entry.match(/(app[A-Za-z0-9]+)\/(tbl[A-Za-z0-9]+)/);
      if (ids) return { base: ids[1], table: ids[2], raw: entry };
      const sep = entry.includes(">") ? entry.indexOf(">") : entry.indexOf("/");
      if (sep < 0) return { base: null, table: entry, raw: entry };
      return { base: entry.slice(0, sep).trim() || null, table: entry.slice(sep + 1).trim(), raw: entry };
    });
}

async function airtableGet<T>(path: string, token: string): Promise<T> {
  const response = await fetch(`${AIRTABLE_API}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (response.status === 401) {
    throw new Error("Airtable rejected the personal access token. Check it was copied in full and not revoked.");
  }
  if (response.status === 403) {
    throw new Error(
      "The Airtable token is missing a permission. Give it the scopes schema.bases:read, data.records:read " +
        "(and data.records:write to let the assistant change rows) and add your bases to it.",
    );
  }
  if (!response.ok) throw new Error(`Airtable request failed with status ${response.status}`);
  return (await response.json()) as T;
}

export default defineHayPlugin((globalCtx) => ({
  name: "Airtable",

  onInitialize(ctx) {
    globalCtx.logger.info("Initializing Airtable plugin");

    ctx.register.config({
      apiToken: {
        type: "string",
        label: "Personal Access Token",
        description:
          "Create one at airtable.com/create/tokens with the scopes schema.bases:read and data.records:read " +
          "(add data.records:write to let the assistant change rows), and add the bases it may use.",
        placeholder: "pat…",
        required: true,
        encrypted: true,
      },
      tables: {
        type: "string",
        label: "Tables the assistant may read",
        description:
          'One per line (or separated by ";"): "Base name / Table name", or paste the table\'s URL ' +
          "from Airtable. The assistant cannot see any other table.",
        placeholder: "Shop / Orders",
        required: true,
      },
      writableTables: {
        type: "string",
        label: "Tables the assistant may change",
        description:
          "Tables where the assistant may add rows and update fields, in the same format. Leave empty to " +
          "keep Airtable read-only. These are readable too. Give each one the customer email field, so its " +
          "rows belong to a customer.",
        required: false,
      },
      ownerEmailField: {
        type: "string",
        label: "Customer email field",
        description:
          'Name of the field that holds the customer\'s email, e.g. "Email". In tables that have it, the ' +
          "assistant only shows or changes the rows of the customer it verified in the conversation.",
        placeholder: "Email",
        required: false,
      },
      customerFields: {
        type: "string",
        label: "Fields customers may change",
        description:
          'Fields a customer may change on an existing row through the assistant, separated by commas, e.g. ' +
          '"Date, Guests". Leave empty and customers cannot change rows (your team still can). Status, ' +
          "payment or price fields usually should not be here.",
        required: false,
      },
      hiddenFields: {
        type: "string",
        label: "Hidden fields",
        description:
          'Field names the assistant never reads, searches or changes, separated by commas, e.g. "Internal ' +
          'notes, Cost price".',
        required: false,
      },
    });

    ctx.register.auth.apiKey({
      id: "airtable-pat",
      label: "Airtable Personal Access Token",
      configField: "apiToken",
    });
  },

  async onValidateAuth(ctx) {
    const token = ctx.config.getOptional<string>("apiToken")?.trim();
    if (!token) throw new Error("Paste an Airtable personal access token");

    // https://airtable.com/developers/web/api/get-user-id-scopes (no scope needed)
    await airtableGet<{ id: string }>("/v0/meta/whoami", token);
    // https://airtable.com/developers/web/api/list-bases (schema.bases:read)
    const bases: AirtableBase[] = [];
    let offset: string | undefined;
    do {
      const page = await airtableGet<{ bases?: AirtableBase[]; offset?: string }>(
        `/v0/meta/bases${offset ? `?offset=${encodeURIComponent(offset)}` : ""}`,
        token,
      );
      bases.push(...(page.bases ?? []));
      offset = page.offset;
    } while (offset);
    if (!bases.length) {
      throw new Error("The token cannot see any base. Add the bases the assistant may use to the token.");
    }

    const writableRefs = parseTableRefs(ctx.config.getOptional<string>("writableTables") ?? "");
    const refs = [...parseTableRefs(ctx.config.getOptional<string>("tables") ?? ""), ...writableRefs];
    const ownerField = normName(ctx.config.getOptional<string>("ownerEmailField") ?? "");
    let ownerFieldFound = false;
    const unowned: string[] = [];
    const schemas = new Map<string, AirtableTable[]>();
    const problems: string[] = [];
    for (const ref of refs) {
      const candidates = ref.base
        ? bases.filter((b) => b.id === ref.base || normName(b.name) === normName(ref.base ?? ""))
        : bases;
      if (!candidates.length) {
        problems.push(`"${ref.raw}" (the token cannot see base "${ref.base}")`);
        continue;
      }
      const matches: AirtableTable[] = [];
      for (const base of candidates.slice(0, 10)) {
        if (!schemas.has(base.id)) {
          // https://airtable.com/developers/web/api/get-base-schema
          const res = await airtableGet<{ tables?: AirtableTable[] }>(`/v0/meta/bases/${base.id}/tables`, token);
          schemas.set(base.id, res.tables ?? []);
        }
        matches.push(
          ...(schemas.get(base.id) ?? []).filter(
            (t) => t.id === ref.table || normName(t.name) === normName(ref.table),
          ),
        );
      }
      if (matches.length !== 1) {
        problems.push(`"${ref.raw}" (${matches.length ? "matches several tables" : "no such table"})`);
        continue;
      }
      const hasOwnerField = (matches[0].fields ?? []).some((f) => normName(f.name) === ownerField);
      if (hasOwnerField) ownerFieldFound = true;
      if (writableRefs.includes(ref) && !(ownerField && hasOwnerField)) unowned.push(matches[0].name);
    }
    if (problems.length) {
      throw new Error(`The token works, but these tables were not found: ${problems.join(", ")}.`);
    }
    if (ownerField && !ownerFieldFound) {
      const name = ctx.config.getOptional<string>("ownerEmailField")?.trim();
      throw new Error(`No enabled table has a field called "${name}". Check "Customer email field".`);
    }

    if (unowned.length) {
      // Not an error: a shared table (e.g. callback requests) can be writable on purpose.
      // The SDK has no non-blocking warning for the settings form, so it is logged here
      // and shown to staff by airtable_list_tables (settingsWarnings).
      ctx.logger.warn(
        "Airtable writable tables without the customer email field: any visitor can add rows there, " +
          "and customers may change the allowed fields on any row",
        { tables: unowned },
      );
    }
    ctx.logger.info("Airtable token validated", { bases: bases.length, tables: refs.length });
    return true;
  },

  async onStart(ctx) {
    if (!ctx.auth.get()) {
      ctx.logger.info("Airtable token not configured; MCP tools are unavailable.");
      return;
    }
    const token = ctx.config.getOptional<string>("apiToken")?.trim();
    const tables = ctx.config.getOptional<string>("tables")?.trim();
    if (!token || !tables) {
      ctx.logger.warn("Airtable token or table list missing; MCP server not started.");
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "airtable-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      env: {
        AIRTABLE_API_TOKEN: token,
        AIRTABLE_TABLES: tables,
        AIRTABLE_WRITABLE_TABLES: ctx.config.getOptional<string>("writableTables") ?? "",
        AIRTABLE_OWNER_EMAIL_FIELD: ctx.config.getOptional<string>("ownerEmailField") ?? "",
        AIRTABLE_HIDDEN_FIELDS: ctx.config.getOptional<string>("hiddenFields") ?? "",
        AIRTABLE_CUSTOMER_FIELDS: ctx.config.getOptional<string>("customerFields") ?? "",
      },
    });
    ctx.logger.info("Airtable MCP server started", { orgId: ctx.org.id });
  },

  // startLocalStdio servers are restarted by the platform on config change and stopped on disable.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Airtable plugin config updated");
  },

  async onDisable(ctx) {
    ctx.logger.info("Airtable plugin disabled", { orgId: ctx.org.id });
  },
}));
