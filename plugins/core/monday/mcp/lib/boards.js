/**
 * The boards the business allowed, resolved against what the connection can see.
 *
 * Config (env, set by the plugin worker from the plugin settings):
 *   MONDAY_READ_BOARDS            boards the assistant may read
 *   MONDAY_WRITE_BOARDS           boards it may also add items, updates and statuses to (read too)
 *   MONDAY_HIDDEN_COLUMNS         column titles or ids it never reads, searches or writes
 *   MONDAY_CUSTOMER_EMAIL_COLUMN  column title or id holding the customer's email (optional)
 *
 * A board entry is a board URL (https://acme.monday.com/boards/1234567890), a
 * board id, or a board name. Entries are separated by new lines, `;` or `,`.
 *
 * Schema: `boards(ids:)` with groups and columns
 * (https://developer.monday.com/api-reference/reference/boards,
 *  https://developer.monday.com/api-reference/reference/columns — `settings` is
 *  the typed JSON that replaced `settings_str` in 2025-10). Cached 5 minutes.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { monday } = require("./client");
const { norm, matchByName, boardLabel } = require("./format");

const CACHE_MS = 5 * 60 * 1000;
const NAME_PAGES = 5; // up to 500 boards scanned to resolve board names
const MAX_BOARDS = 100;

const BOARDS_BY_ID = `query BoardsById($ids: [ID!]) {
  boards(ids: $ids, limit: 100) {
    id
    name
    state
    workspace { name }
    groups { id title }
    columns { id title type settings }
  }
}`;

const BOARD_NAMES = `query BoardNames($page: Int!) {
  boards(limit: 100, page: $page, state: active) { id name }
}`;

const splitList = (raw) =>
  String(raw || "")
    .split(/[\n;,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Parse one board entry into `{ id }` or `{ name }` (with `raw`). */
function parseBoardRef(raw) {
  const fromUrl = raw.match(/\/boards\/(\d+)/);
  if (fromUrl) return { id: fromUrl[1], raw };
  if (/^\d+$/.test(raw)) return { id: raw, raw };
  return { name: raw, raw };
}

function settings() {
  return {
    read: splitList(process.env.MONDAY_READ_BOARDS).map(parseBoardRef),
    write: splitList(process.env.MONDAY_WRITE_BOARDS).map(parseBoardRef),
    hidden: new Set(splitList(process.env.MONDAY_HIDDEN_COLUMNS).map(norm)),
    ownerColumn: norm(process.env.MONDAY_CUSTOMER_EMAIL_COLUMN || ""),
  };
}

/** `settings` arrives as a JSON object; older answers may carry a string. */
function parseSettings(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

let cache = null;

function resetCaches() {
  cache = null;
}

async function resolveNames(refs, problems) {
  const named = refs.filter((r) => r.name);
  if (!named.length) return new Map();
  const boards = [];
  for (let page = 1; page <= NAME_PAGES; page += 1) {
    const data = await monday(BOARD_NAMES, { page }, { operation: "list boards" });
    const batch = (data && data.boards) || [];
    boards.push(...batch);
    if (batch.length < 100) break;
  }
  const ids = new Map();
  for (const ref of named) {
    const exact = boards.filter((b) => norm(b.name) === norm(ref.name));
    if (exact.length === 1) ids.set(ref.raw, String(exact[0].id));
    else if (exact.length > 1) {
      problems.push(
        `"${ref.raw}": several boards have that name (ids ${exact.map((b) => b.id).join(", ")}). ` +
          "Paste the board's link instead.",
      );
    } else {
      problems.push(`"${ref.raw}": no board with that name is visible to the connected user.`);
    }
  }
  return ids;
}

/**
 * The allowed boards: `{ boards: [{ id, name, workspace, groups, columns,
 * allColumns, writable }], problems: string[] }`. `columns` leaves out hidden
 * columns; `allColumns` keeps them (for the customer email column). Cached 5 minutes.
 */
async function allowedBoards() {
  if (cache && cache.at > Date.now() - CACHE_MS) return cache.value;
  const { read, write, hidden } = settings();
  const problems = [];
  const names = await resolveNames([...read, ...write], problems);

  const wanted = new Map(); // id -> writable
  for (const [refs, writable] of [
    [read, false],
    [write, true],
  ]) {
    for (const ref of refs) {
      const id = ref.id || names.get(ref.raw);
      if (id) wanted.set(id, writable || Boolean(wanted.get(id)));
    }
  }

  const ids = [...wanted.keys()].slice(0, MAX_BOARDS);
  if (wanted.size > MAX_BOARDS) problems.push(`Only the first ${MAX_BOARDS} boards are used.`);
  const data = ids.length ? await monday(BOARDS_BY_ID, { ids }, { operation: "read boards" }) : null;
  const found = new Map(((data && data.boards) || []).map((b) => [String(b.id), b]));

  const boards = [];
  for (const id of ids) {
    const b = found.get(id);
    if (!b || b.state === "deleted" || b.state === "archived") {
      problems.push(`Board ${id} is not visible to the connected user (or was archived).`);
      continue;
    }
    const allColumns = (b.columns || []).map((c) => ({
      id: String(c.id),
      title: c.title,
      type: c.type,
      settings: parseSettings(c.settings),
    }));
    boards.push({
      id: String(b.id),
      name: b.name,
      workspace: b.workspace ? b.workspace.name : null,
      groups: (b.groups || []).map((g) => ({ id: String(g.id), title: g.title })),
      allColumns,
      columns: allColumns.filter((c) => !hidden.has(norm(c.title)) && !hidden.has(norm(c.id))),
      writable: wanted.get(id),
    });
  }
  const value = { boards, problems };
  cache = { at: Date.now(), value };
  return value;
}

const names = (list) => list.map(boardLabel).join(", ") || "none";

/**
 * The allowed board the agent means. With no name and one allowed board, that
 * one. `forWrite` limits the choice to writable boards and refuses read-only ones.
 */
async function pickBoard(query, { forWrite = false } = {}) {
  const { boards, problems } = await allowedBoards();
  const pool = forWrite ? boards.filter((b) => b.writable) : boards;

  if (!boards.length) {
    throw toolError(
      "PRECONDITION",
      "No monday.com board is enabled for the assistant yet. The business must list the boards " +
        "in the monday.com plugin settings." +
        (problems.length ? ` Problems: ${problems.join(" ")}` : ""),
    );
  }
  if (!String(query || "").trim()) {
    if (pool.length === 1) return pool[0];
    if (!pool.length) {
      throw toolError(
        "PRECONDITION",
        "The business has not allowed the assistant to change any monday.com board. Hand the " +
          "request to the team instead.",
      );
    }
    throw toolError("BAD_INPUT", `Say which board to use: ${names(pool)}.`, {
      details: { boards: pool.map(boardLabel) },
    });
  }

  const raw = String(query).trim();
  const ref = parseBoardRef(raw);
  let { match, candidates } = ref.id
    ? { match: boards.find((b) => b.id === ref.id) || null, candidates: [] }
    : matchByName(boards, raw, (b) => b.name);
  if (!match && !candidates.length && !ref.id) {
    ({ match, candidates } = matchByName(boards, raw, (b) => `${b.workspace || ""} ${b.name}`));
  }
  if (!match) {
    if (candidates.length) {
      throw toolError("BAD_INPUT", `Several boards match "${raw}". Which one: ${names(candidates)}?`, {
        details: { matches: candidates.map(boardLabel) },
      });
    }
    throw toolError(
      "PRECONDITION",
      `"${raw}" is not a board the assistant may use. Enabled boards: ${names(boards)}.`,
    );
  }
  if (forWrite && !match.writable) {
    throw toolError(
      "PRECONDITION",
      `${boardLabel(match)} is read-only for the assistant: the business did not allow changes to ` +
        `it. ${pool.length ? `Boards it may change: ${names(pool)}.` : "Hand the request to the team instead."}`,
    );
  }
  return match;
}

/** The allowed board with this id, or null (the item is on a board the assistant may not use). */
async function boardById(id) {
  const { boards } = await allowedBoards();
  return boards.find((b) => b.id === String(id)) || null;
}

/** A visible column of the board, by title or id. The item name column when `query` is empty. */
function pickColumn(board, query, { types } = {}) {
  const pool = types ? board.columns.filter((c) => types.includes(c.type)) : board.columns;
  const raw = String(query || "").trim();
  if (!raw) {
    if (!types) {
      const nameCol = board.columns.find((c) => c.id === "name");
      if (nameCol) return nameCol;
    }
    if (pool.length === 1) return pool[0];
    throw toolError(
      "BAD_INPUT",
      `Say which column of ${board.name} to use: ${pool.map((c) => c.title).join(", ") || "none"}.`,
    );
  }
  const { hidden } = settings();
  if (hidden.has(norm(raw))) {
    throw toolError("PRECONDITION", `The column "${raw}" is not available to the assistant.`);
  }
  const { match, candidates } = matchByName(pool, raw, (c) => c.title);
  if (match) return match;
  const list = (candidates.length ? candidates : pool).map((c) => c.title).join(", ");
  throw toolError(
    "BAD_INPUT",
    candidates.length
      ? `Several columns of ${board.name} match "${raw}": ${list}. Which one?`
      : `${board.name} has no ${types ? `${types.join("/")} ` : ""}column "${raw}". Columns: ${list}.`,
  );
}

/** The column that holds the item's customer email, if the business set one and this board has it. */
function ownerColumnOf(board) {
  const { ownerColumn } = settings();
  if (!ownerColumn) return null;
  return (
    board.allColumns.find((c) => norm(c.title) === ownerColumn || norm(c.id) === ownerColumn) ||
    null
  );
}

/** A group of the board by title or id, or null for the board's default (top) group. */
function pickGroup(board, query) {
  const raw = String(query || "").trim();
  if (!raw) return null;
  const { match, candidates } = matchByName(board.groups, raw, (g) => g.title);
  if (match) return match;
  const list = (candidates.length ? candidates : board.groups).map((g) => g.title).join(", ");
  throw toolError(
    "BAD_INPUT",
    candidates.length
      ? `Several groups of ${board.name} match "${raw}": ${list}. Which one?`
      : `${board.name} has no group "${raw}". Groups: ${list}.`,
  );
}

module.exports = {
  parseBoardRef,
  splitList,
  allowedBoards,
  pickBoard,
  boardById,
  pickColumn,
  pickGroup,
  ownerColumnOf,
  resetCaches,
  BOARDS_BY_ID,
  BOARD_NAMES,
};
