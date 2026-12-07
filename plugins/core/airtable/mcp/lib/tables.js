/**
 * The tables the business allowed, resolved against what the token can see.
 *
 * Config (env, set by the plugin worker from the plugin settings):
 *   AIRTABLE_TABLES           tables the assistant may read
 *   AIRTABLE_WRITABLE_TABLES  tables it may also add rows to and update (read too)
 *   AIRTABLE_HIDDEN_FIELDS    field names it never reads, searches or writes
 *   AIRTABLE_OWNER_EMAIL_FIELD field name that holds the customer's email (optional)
 *   AIRTABLE_CUSTOMER_FIELDS  field names a customer (not staff) may change on an
 *                             existing row; empty = customers change nothing
 *
 * A table entry is an Airtable URL (https://airtable.com/appXXXX/tblYYYY/...),
 * `appXXXX/tblYYYY`, `Base name / Table name` (or `Base > Table`), or a table
 * name alone. Entries are separated by new lines, `;` or `,`.
 *
 * Schema: GET /v0/meta/bases and GET /v0/meta/bases/{baseId}/tables
 * (https://airtable.com/developers/web/api/list-bases,
 *  https://airtable.com/developers/web/api/get-base-schema), cached 5 minutes.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { airtableApi } = require("./client");
const { norm, matchByName, tableLabel } = require("./format");

const CACHE_MS = 5 * 60 * 1000;
const MAX_BASES_SCANNED = 10;

/** Field types Airtable computes; the API cannot write them (field-model docs). */
const READ_ONLY_TYPES = new Set([
  "aiText",
  "autoNumber",
  "button",
  "count",
  "createdBy",
  "createdTime",
  "formula",
  "lastModifiedBy",
  "lastModifiedTime",
  "multipleLookupValues",
  "rollup",
  "externalSyncSource",
]);

const splitList = (raw) =>
  String(raw || "")
    .split(/[\n;,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Parse one table entry into `{ base, table, raw }` (base may be null). */
function parseTableRef(raw) {
  const ids = raw.match(/(app[A-Za-z0-9]+)\/(tbl[A-Za-z0-9]+)/);
  if (ids) return { base: ids[1], table: ids[2], raw };
  const sep = raw.includes(">") ? raw.indexOf(">") : raw.indexOf("/");
  if (sep < 0) return { base: null, table: raw, raw };
  return { base: raw.slice(0, sep).trim() || null, table: raw.slice(sep + 1).trim(), raw };
}

function settings() {
  return {
    read: splitList(process.env.AIRTABLE_TABLES).map(parseTableRef),
    write: splitList(process.env.AIRTABLE_WRITABLE_TABLES).map(parseTableRef),
    hidden: new Set(splitList(process.env.AIRTABLE_HIDDEN_FIELDS).map(norm)),
    ownerField: norm(process.env.AIRTABLE_OWNER_EMAIL_FIELD || ""),
    customerFields: new Set(splitList(process.env.AIRTABLE_CUSTOMER_FIELDS).map(norm)),
  };
}

let cache = null;
const schemaCache = new Map();

function resetCaches() {
  cache = null;
  schemaCache.clear();
}

async function listBases() {
  const bases = [];
  let offset;
  do {
    const res = await airtableApi("GET", "/v0/meta/bases", { query: { offset } });
    bases.push(...((res && res.bases) || []));
    offset = res && res.offset;
  } while (offset);
  return bases;
}

async function baseSchema(baseId) {
  const hit = schemaCache.get(baseId);
  if (hit && hit.at > Date.now() - CACHE_MS) return hit.tables;
  const res = await airtableApi("GET", `/v0/meta/bases/${encodeURIComponent(baseId)}/tables`, {
    throttleKey: baseId,
  });
  const tables = (res && res.tables) || [];
  schemaCache.set(baseId, { at: Date.now(), tables });
  return tables;
}

/** Find the table one config entry names. Returns `{ table }` or `{ problem }`. */
async function resolveRef(ref, bases) {
  let candidates = bases;
  if (ref.base) {
    const { match, candidates: found } = matchByName(bases, ref.base, (b) => b.name);
    if (!match) {
      return {
        problem: found.length
          ? `"${ref.raw}": several bases match "${ref.base}" (${found.map((b) => b.name).join(", ")}).`
          : `"${ref.raw}": the token cannot see a base called "${ref.base}". Add the base to the token.`,
      };
    }
    candidates = [match];
  } else if (bases.length > MAX_BASES_SCANNED) {
    return { problem: `"${ref.raw}": name the base too, e.g. "Base name / ${ref.table}".` };
  }

  const found = [];
  for (const base of candidates) {
    const tables = await baseSchema(base.id);
    const exact = tables.filter((t) => t.id === ref.table || norm(t.name) === norm(ref.table));
    for (const t of exact) found.push({ ...t, baseId: base.id, baseName: base.name });
  }
  if (found.length === 1) return { table: found[0] };
  if (found.length > 1) {
    return {
      problem: `"${ref.raw}": a table with that name is in several bases (${found
        .map((t) => t.baseName)
        .join(", ")}). Write it as "Base name / ${ref.table}".`,
    };
  }
  return { problem: `"${ref.raw}": no table with that name or id in the bases the token can see.` };
}

/**
 * The allowed tables: `{ tables: [{ id, name, baseId, baseName, primaryFieldId,
 * fields, writable }], problems: string[] }`. Cached for 5 minutes.
 */
async function allowedTables() {
  if (cache && cache.at > Date.now() - CACHE_MS) return cache.value;
  const { read, write } = settings();
  const bases = await listBases();
  const byId = new Map();
  const problems = [];
  for (const [refs, writable] of [
    [read, false],
    [write, true],
  ]) {
    for (const ref of refs) {
      const { table, problem } = await resolveRef(ref, bases);
      if (problem) problems.push(problem);
      else {
        const known = byId.get(table.id);
        byId.set(table.id, { ...table, writable: writable || Boolean(known && known.writable) });
      }
    }
  }
  const value = { tables: [...byId.values()], problems, bases };
  cache = { at: Date.now(), value };
  return value;
}

/**
 * The allowed table the agent means. With no name and one allowed table, that
 * one. `forWrite` limits the choice to writable tables and refuses read-only ones.
 */
async function pickTable(query, { forWrite = false } = {}) {
  const { tables, problems } = await allowedTables();
  const pool = forWrite ? tables.filter((t) => t.writable) : tables;
  const names = (list) => list.map(tableLabel).join(", ") || "none";

  if (!tables.length) {
    throw toolError(
      "PRECONDITION",
      "No Airtable table is enabled for the assistant yet. The business must list the tables in the " +
        "Airtable plugin settings." +
        (problems.length ? ` Problems: ${problems.join(" ")}` : ""),
    );
  }
  if (!String(query || "").trim()) {
    if (pool.length === 1) return pool[0];
    throw toolError(
      "BAD_INPUT",
      `Say which table to use: ${names(pool)}.`,
      { details: { tables: pool.map(tableLabel) } },
    );
  }

  const label = (t) => `${t.baseName} ${t.name}`;
  let { match, candidates } = matchByName(tables, query, (t) => t.name);
  if (!match && !candidates.length) ({ match, candidates } = matchByName(tables, query, label));
  if (!match) {
    if (candidates.length) {
      throw toolError("BAD_INPUT", `Several tables match "${query}". Which one: ${names(candidates)}?`, {
        details: { matches: candidates.map(tableLabel) },
      });
    }
    throw toolError(
      "PRECONDITION",
      `"${query}" is not a table the assistant may use. Enabled tables: ${names(tables)}.`,
    );
  }
  if (forWrite && !match.writable) {
    throw toolError(
      "PRECONDITION",
      `${tableLabel(match)} is read-only for the assistant: the business did not allow changes to it. ` +
        (pool.length
          ? `Tables it may change: ${names(pool)}.`
          : "Hand the request to the team instead."),
    );
  }
  return match;
}

/** A field of the table the agent may use (not hidden). Primary field when `query` is empty. */
function pickField(table, query) {
  const { hidden } = settings();
  const visible = table.fields.filter((f) => !hidden.has(norm(f.name)));
  if (!String(query || "").trim()) {
    const primary = visible.find((f) => f.id === table.primaryFieldId);
    if (primary) return primary;
    throw toolError("BAD_INPUT", `Say which field of ${table.name} to search.`);
  }
  if (hidden.has(norm(query))) {
    throw toolError("PRECONDITION", `The field "${query}" is not available to the assistant.`);
  }
  const { match, candidates } = matchByName(visible, query, (f) => f.name);
  if (match) return match;
  const list = (candidates.length ? candidates : visible).map((f) => f.name).join(", ");
  throw toolError(
    "BAD_INPUT",
    candidates.length
      ? `Several fields of ${table.name} match "${query}": ${list}. Which one?`
      : `${table.name} has no field "${query}". Fields: ${list}.`,
  );
}

/** The field that names the row's customer, if the business set one and this table has it. */
function ownerFieldOf(table) {
  const { ownerField } = settings();
  if (!ownerField) return null;
  return table.fields.find((f) => norm(f.name) === ownerField) || null;
}

const hiddenFields = () => settings().hidden;
const customerFields = () => settings().customerFields;

/** Writable tables without the customer email field: any caller may add rows there, owned by nobody. */
function unownedWritableTables(tables) {
  return tables.filter((t) => t.writable && !ownerFieldOf(t));
}

module.exports = {
  READ_ONLY_TYPES,
  parseTableRef,
  splitList,
  allowedTables,
  pickTable,
  pickField,
  ownerFieldOf,
  hiddenFields,
  customerFields,
  unownedWritableTables,
  baseTables: baseSchema,
  MAX_BASES_SCANNED,
  resetCaches,
};
