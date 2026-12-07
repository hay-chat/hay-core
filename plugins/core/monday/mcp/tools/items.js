/**
 * Item tools: the playbook steps "look up my request", "show me its status and
 * latest replies", "open a request / lead / bug report", "add a comment",
 * "move it to Done".
 *
 *   monday_find_items     items_page_by_column_values
 *                         (https://developer.monday.com/api-reference/reference/items-page-by-column-values)
 *   monday_get_item       items(ids:) with column_values and updates
 *                         (https://developer.monday.com/api-reference/reference/items,
 *                          https://developer.monday.com/api-reference/reference/updates)
 *   monday_create_item    create_item (writable boards only)
 *   monday_add_update     create_update (writable boards only)
 *   monday_change_status  change_multiple_column_values with {index: <label id>}
 *                         (https://developer.monday.com/api-reference/reference/status)
 *
 * Every document below is constant; ids, names and values travel as variables.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { monday } = require("../lib/client");
const { handle, norm, shapeItem, shapeUpdates, boardLabel, textToHtml } = require("../lib/format");
const { pickBoard, boardById, pickColumn, pickGroup, ownerColumnOf } = require("../lib/boards");
const {
  ownerScope,
  ownerForNewItem,
  ownsItem,
  labelUnverified,
  UNVERIFIED_ITEM,
} = require("../lib/access");
const { buildColumnValues, encodeValue, pickLabel } = require("../lib/values");

const ITEM_FIELDS = `id name state url created_at updated_at
    board { id name }
    group { id title }
    column_values { id type text value }`;

const FIND_ITEMS = `query FindItems($boardId: ID!, $limit: Int!, $columns: [ItemsPageByColumnValuesQuery!]) {
  items_page_by_column_values(board_id: $boardId, limit: $limit, columns: $columns) {
    cursor
    items { ${ITEM_FIELDS} }
  }
}`;

const GET_ITEM = `query GetItem($ids: [ID!], $updates: Int) {
  items(ids: $ids) {
    ${ITEM_FIELDS}
    updates(limit: $updates) { id text_body created_at creator { name } }
  }
}`;

const CREATE_ITEM = `mutation CreateItem($boardId: ID!, $groupId: String, $itemName: String!, $columnValues: JSON) {
  create_item(board_id: $boardId, group_id: $groupId, item_name: $itemName, column_values: $columnValues) {
    ${ITEM_FIELDS}
  }
}`;

const ADD_UPDATE = `mutation AddUpdate($itemId: ID!, $body: String!) {
  create_update(item_id: $itemId, body: $body) { id created_at }
}`;

const CHANGE_VALUES = `mutation ChangeValues($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
  change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues) {
    ${ITEM_FIELDS}
  }
}`;

/** Column types items_page_by_column_values refuses (see its docs). */
const UNSEARCHABLE = new Set([
  "auto_number",
  "board_relation",
  "color_picker",
  "creation_log",
  "file",
  "formula",
  "item_id",
  "last_updated",
  "location",
  "mirror",
  "rating",
  "tags",
  "time_tracking",
  "vote",
]);

const MAX_NAME = 255;

const STAFF_ONLY_STATUS =
  "NOT DONE. Only the team can change an item's status. Record what the customer said with " +
  "monday_add_update, and tell them the team will follow up.";

const BOARD = z
  .string()
  .optional()
  .describe('Board name, id or link, e.g. "Support requests". Omit when only one board is enabled.');
const ITEM_ID = z
  .string()
  .optional()
  .describe('Item id from an earlier result (or the item link), e.g. "1234567890".');
const COLUMN = z
  .string()
  .optional()
  .describe('Column to search by, e.g. "Order number" or "Email". Omit for the item name.');
const VALUE = z
  .string()
  .optional()
  .describe('The value as the customer said it, e.g. "1042" or "ana@example.com".');

/** "1234567890", "#1234567890" or an item link → the id, else null. */
function parseItemId(raw) {
  const text = String(raw || "").trim();
  const link = text.match(/\/pulses\/(\d+)/);
  if (link) return link[1];
  const plain = text.replace(/^#/, "");
  return /^\d+$/.test(plain) ? plain : null;
}

/** Items where `column` equals `value`, limited to the caller's own items on owned boards. */
async function searchItems(board, column, value, scope, limit) {
  if (UNSEARCHABLE.has(column.type)) {
    throw toolError(
      "BAD_INPUT",
      `${column.title} is a ${column.type} column, which monday.com cannot search. Search by ` +
        "another column (call monday_list_boards to see them).",
    );
  }
  const wanted = String(value).trim();
  if (scope.email && column.id === scope.column.id && norm(wanted) !== norm(scope.email)) {
    throw toolError(
      "PRECONDITION",
      "That is not the verified customer's email. Only their own items can be looked up.",
    );
  }
  const columns = [{ column_id: column.id, column_values: [wanted] }];
  if (scope.email && column.id !== scope.column.id) {
    columns.push({ column_id: scope.column.id, column_values: [scope.email] });
  }
  const data = await monday(
    FIND_ITEMS,
    { boardId: board.id, limit, columns },
    { operation: "find items" },
  );
  const page = (data && data.items_page_by_column_values) || {};
  const items = (page.items || []).filter((it) => !scope.email || ownsItem(it, scope.column, scope.email));
  return { items, more: Boolean(page.cursor) };
}

function notFound(board, column, value, scope) {
  return toolError(
    "NOT_FOUND",
    `No item on ${boardLabel(board)} where ${column.title} is "${String(value).trim()}"` +
      `${scope.email ? " for this customer" : ""}. Check the value with the customer (monday.com ` +
      "matches the whole value), or search another column.",
  );
}

async function fetchItem(id, updates) {
  const data = await monday(GET_ITEM, { ids: [id], updates }, { operation: "get item" });
  const item = data && data.items && data.items[0];
  if (!item || item.state === "deleted") {
    throw toolError("NOT_FOUND", `No monday.com item ${id}. Look it up with monday_find_items.`);
  }
  return item;
}

/**
 * The item the agent means, by id or by a unique column match, on a board the
 * assistant may use (and change, with `forWrite`), owned by the caller where
 * the board holds customers' items.
 */
async function resolveItem(args, extra, { forWrite = false, updates = 1 } = {}) {
  if (args.item_id) {
    const id = parseItemId(args.item_id);
    if (!id) throw toolError("BAD_INPUT", `"${args.item_id}" is not a monday.com item id (digits only).`);
    const item = await fetchItem(id, updates);
    const board = await boardById(item.board && item.board.id);
    if (!board) {
      throw toolError(
        "PRECONDITION",
        `Item ${id} is not on a board the assistant may use, so it cannot be shown or changed.`,
      );
    }
    if (forWrite && !board.writable) {
      throw toolError(
        "PRECONDITION",
        `${boardLabel(board)} is read-only for the assistant. Hand the request to the team instead.`,
      );
    }
    const scope = ownerScope(board, extra);
    if (scope.email && !ownsItem(item, scope.column, scope.email)) {
      throw toolError(
        "PRECONDITION",
        `That item on ${board.name} does not belong to the verified customer, so it cannot be shown or changed.`,
      );
    }
    return { board, item };
  }

  if (!String(args.value || "").trim()) {
    throw toolError("BAD_INPUT", "Say which item: give item_id, or a column and the value to look for.");
  }
  const board = await pickBoard(args.board, { forWrite });
  const scope = ownerScope(board, extra);
  const column = pickColumn(board, args.column);
  const { items } = await searchItems(board, column, args.value, scope, 5);
  if (!items.length) throw notFound(board, column, args.value, scope);
  if (items.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `${items.length} items on ${board.name} have ${column.title} "${String(args.value).trim()}". ` +
        "Ask the customer which one, then pass its item_id.",
      { details: { matches: items.map((it) => shapeItem(board, it)) } },
    );
  }
  return { board, item: await fetchItem(String(items[0].id), updates) };
}

/** The status column to change: the named one, else the board's only one, else the one called "Status". */
function statusColumn(board, query) {
  if (!String(query || "").trim()) {
    const main = board.columns.find((c) => c.type === "status" && (c.id === "status" || norm(c.title) === "status"));
    const all = board.columns.filter((c) => c.type === "status");
    if (all.length > 1 && main) return main;
  }
  return pickColumn(board, query, { types: ["status"] });
}

function registerItemTools(server) {
  server.tool(
    "monday_find_items",
    "Find items on an enabled monday.com board (READ): a support request by ticket or order " +
      "number, a lead or a customer's requests by email, a bug report by title. Give the column " +
      "and the value the customer said; the column defaults to the item name. monday.com matches " +
      "the whole value (text ignores case). Returns up to `limit` items with their columns. On " +
      "boards that hold customers' items, only the verified customer's own items are returned. " +
      "Call monday_get_item for an item's latest updates.",
    {
      board: BOARD,
      column: COLUMN,
      value: VALUE,
      limit: z.number().int().min(1).max(20).optional().describe("Most items to return (default 5)."),
    },
    handle(async (args, extra) => {
      if (!String(args.value || "").trim()) throw toolError("BAD_INPUT", "Give the value to look for.");
      const board = await pickBoard(args.board);
      const scope = ownerScope(board, extra);
      const column = pickColumn(board, args.column);
      const limit = args.limit || 5;
      const { items, more } = await searchItems(board, column, args.value, scope, limit);
      if (!items.length) throw notFound(board, column, args.value, scope);
      const shaped = items.map((it) => shapeItem(board, it));
      return {
        board: boardLabel(board),
        searched: { column: column.title, value: String(args.value).trim() },
        items: shaped,
        more,
        summary:
          `Found ${shaped.length}${more ? "+" : ""} item(s) on ${boardLabel(board)} where ` +
          `${column.title} is "${String(args.value).trim()}": ${shaped.map((i) => i.name).join(", ")}.` +
          (more ? " There are more; ask the customer for something more specific." : ""),
      };
    }),
  );

  server.tool(
    "monday_get_item",
    "Read one monday.com item with all its columns and its latest updates (comments) (READ): " +
      "\"what is the status of my request?\", \"did the team reply?\". Pass item_id from " +
      "monday_find_items, or board + column + value when they match exactly one item.",
    {
      item_id: ITEM_ID,
      board: BOARD,
      column: COLUMN,
      value: VALUE,
      updates: z.number().int().min(0).max(20).optional().describe("How many recent updates to include (default 5)."),
    },
    handle(async (args, extra) => {
      const count = args.updates ?? 5;
      const { board, item } = await resolveItem(args, extra, { updates: Math.max(count, 1) });
      const shaped = shapeItem(board, item);
      const updates = shapeUpdates(item.updates).slice(0, count);
      const status = board.columns.find((c) => c.type === "status");
      const statusText = status ? shaped.columns[status.title] : undefined;
      return {
        item: { ...shaped, createdAt: item.created_at },
        updates,
        summary:
          `${shaped.name} on ${shaped.board}${shaped.group ? `, group ${shaped.group}` : ""}` +
          `${statusText ? `, ${status.title}: ${statusText}` : ""}. ` +
          (updates.length
            ? `Latest update${updates[0].author ? ` by ${updates[0].author}` : ""} (${updates[0].at}): ${updates[0].text.slice(0, 200)}`
            : "No updates yet."),
      };
    }),
  );

  server.tool(
    "monday_create_item",
    "Create an item on a monday.com board the business allowed the assistant to change (WRITE): " +
      "a support request, a lead, a bug report, a callback. Give item_name (a short title), " +
      "optionally the group (e.g. \"New requests\") and column values by column title. Status and " +
      "dropdown columns take one of their existing labels (monday_list_boards lists them); dates " +
      "YYYY-MM-DD; phones with country code. Confirm the details with the customer first. On " +
      "boards that hold customers' items, the verified customer's email is filled in for them; " +
      "an email from a customer who is not verified is passed on in an update instead.",
    {
      board: BOARD,
      group: z.string().optional().describe('Group title, e.g. "New requests". Omit for the board\'s top group.'),
      item_name: z.string().describe('Short title of the item, e.g. "Order 1042 arrived damaged".'),
      column_values: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Column title → value, e.g. { "Email": "ana@example.com", "Priority": "High", "Order number": "1042" }.'),
    },
    handle(async (args, extra) => {
      const board = await pickBoard(args.board, { forWrite: true });
      const unverified = callerIdentity(extra).trust === "none";
      const name = (unverified ? UNVERIFIED_ITEM : "") + String(args.item_name || "").trim();
      if (name === UNVERIFIED_ITEM || !name) {
        throw toolError("BAD_INPUT", "Give item_name, a short title for the item.");
      }
      if (name.length > MAX_NAME) {
        throw toolError("BAD_INPUT", `item_name is ${name.length} characters; monday.com allows ${MAX_NAME}. Shorten it.`);
      }
      const group = pickGroup(board, args.group);
      const { values } = buildColumnValues(board, args.column_values, { allowClear: false });

      const owner = ownerForNewItem(board, extra);
      let claimedEmail = null;
      if (owner.column && owner.email) {
        const given = values[owner.column.id];
        const ownerValue = encodeValue(owner.column, owner.email);
        if (given !== undefined && JSON.stringify(given).toLowerCase() !== JSON.stringify(ownerValue).toLowerCase()) {
          throw toolError(
            "PRECONDITION",
            `${owner.column.title} must be the verified customer's own email (${owner.email}).`,
          );
        }
        values[owner.column.id] = ownerValue;
      } else if (owner.column && !owner.staff && values[owner.column.id] !== undefined) {
        // A typed email is not proof: the item would show up as that customer's own.
        const given = values[owner.column.id];
        claimedEmail = (given && given.email) || String(given);
        delete values[owner.column.id];
      }

      const data = await monday(
        CREATE_ITEM,
        {
          boardId: board.id,
          groupId: group ? group.id : null,
          itemName: name,
          columnValues: Object.keys(values).length ? JSON.stringify(values) : null,
        },
        { operation: "create item" },
      );
      const item = data && data.create_item;
      if (!item) throw toolError("OUTCOME_UNKNOWN", "monday.com did not return the new item. Search for it before trying again.");
      const shaped = shapeItem(board, item);

      let warning;
      if (claimedEmail) {
        try {
          await monday(
            ADD_UPDATE,
            {
              itemId: String(item.id),
              body: textToHtml(labelUnverified(`${owner.column.title} given in the chat: ${claimedEmail}`)),
            },
            { operation: "add update" },
          );
        } catch (err) {
          warning = `The item was created but the email given was not saved (${err.message}). Add it with monday_add_update.`;
        }
      }
      return {
        status: "CREATED",
        item: shaped,
        ...(warning ? { warning } : {}),
        summary: `Created "${shaped.name}" on ${shaped.board}${shaped.group ? ` in ${shaped.group}` : ""} (item ${shaped.id}).`,
      };
    }),
  );

  server.tool(
    "monday_add_update",
    "Add an update (a comment the team sees on the item) to a monday.com item on a board the " +
      "business allowed the assistant to change (WRITE, note): what the customer said, a summary " +
      "of the chat, new details. Plain text; line breaks are kept. Pass item_id, or board + " +
      "column + value matching exactly one item. On a board without customers' items, an " +
      "update from anyone but the team is labelled as unverified chat input.",
    {
      item_id: ITEM_ID,
      board: BOARD,
      column: COLUMN,
      value: VALUE,
      text: z.string().describe("The update text, e.g. \"Customer confirmed the new delivery address: …\"."),
    },
    handle(async (args, extra) => {
      const text = String(args.text || "").trim();
      if (!text) throw toolError("BAD_INPUT", "Give the text of the update.");
      const { board, item } = await resolveItem(args, extra, { forWrite: true });
      // On an owned board resolveItem only lets staff or the item's verified customer through;
      // elsewhere nobody but staff is the item's customer of record.
      const labelled = callerIdentity(extra).trust !== "staff" && !ownerColumnOf(board);
      const data = await monday(
        ADD_UPDATE,
        { itemId: String(item.id), body: textToHtml(labelled ? labelUnverified(text) : text) },
        { operation: "add update" },
      );
      const update = data && data.create_update;
      return {
        status: "ADDED",
        item: { id: String(item.id), name: item.name, board: boardLabel(board) },
        update: update ? { id: String(update.id), at: update.created_at } : undefined,
        summary: `Added an update to "${item.name}" on ${boardLabel(board)}.`,
      };
    }),
  );

  server.tool(
    "monday_change_status",
    "Change a status column of a monday.com item on a board the business allowed the assistant " +
      "to change (WRITE): mark a request \"Waiting for customer\", reopen it, set a lead to " +
      "\"Contacted\". The status must be one of the column's existing labels (matching ignores " +
      "case; the error lists them). Pass item_id, or board + column + value matching one item. " +
      "Returns the old and new status. Team members only: for a customer, record what they " +
      "asked with monday_add_update.",
    {
      item_id: ITEM_ID,
      board: BOARD,
      column: COLUMN,
      value: VALUE,
      status: z.string().describe('The new status label, e.g. "Waiting for customer".'),
      status_column: z
        .string()
        .optional()
        .describe('Status column title, e.g. "Priority". Omit when the board has one status column.'),
    },
    handle(async (args, extra) => {
      if (callerIdentity(extra).trust !== "staff") throw toolError("PRECONDITION", STAFF_ONLY_STATUS);
      if (!String(args.status || "").trim()) throw toolError("BAD_INPUT", "Give the new status label.");
      const { board, item } = await resolveItem(args, extra, { forWrite: true });
      const column = statusColumn(board, args.status_column);
      const label = pickLabel(column, String(args.status).trim());
      const current = (item.column_values || []).find((c) => c.id === column.id);
      const before = current && current.text ? current.text : null;
      const summaryBase = `"${item.name}" on ${boardLabel(board)}`;
      if (before && norm(before) === norm(label.label)) {
        return {
          status: "UNCHANGED",
          before,
          after: before,
          summary: `${column.title} of ${summaryBase} is already ${before}.`,
        };
      }
      const data = await monday(
        CHANGE_VALUES,
        {
          boardId: board.id,
          itemId: String(item.id),
          columnValues: JSON.stringify({ [column.id]: { index: label.id } }),
        },
        { operation: "change status" },
      );
      const updated = data && data.change_multiple_column_values;
      const now = updated && (updated.column_values || []).find((c) => c.id === column.id);
      const after = now && now.text ? now.text : label.label;
      return {
        status: "UPDATED",
        column: column.title,
        before,
        after,
        summary: `${column.title} of ${summaryBase} changed from ${before || "empty"} to ${after}.`,
      };
    }),
  );
}

module.exports = {
  registerItemTools,
  parseItemId,
  FIND_ITEMS,
  GET_ITEM,
  CREATE_ITEM,
  ADD_UPDATE,
  CHANGE_VALUES,
};
