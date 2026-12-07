/**
 * monday_list_boards: which boards the assistant may use, with their groups,
 * columns and status labels, so the agent knows what to search and set.
 */

const { allowedBoards, ownerColumnOf } = require("../lib/boards");
const { columnLabels } = require("../lib/values");
const { handle, boardLabel } = require("../lib/format");

function describeBoard(board) {
  return {
    id: board.id,
    name: board.name,
    workspace: board.workspace || undefined,
    access: board.writable ? "read and change" : "read only",
    customerItems: Boolean(ownerColumnOf(board)),
    groups: board.groups.map((g) => g.title),
    columns: board.columns.map((c) => {
      const out = { title: c.title, type: c.type };
      if (c.type === "status" || c.type === "dropdown") {
        const labels = columnLabels(c).map((l) => l.label);
        if (labels.length) out.labels = labels;
      }
      return out;
    }),
  };
}

function registerBoardTools(server) {
  server.tool(
    "monday_list_boards",
    "List the monday.com boards the assistant may use (READ), with their groups, columns (title " +
      "and type) and the labels of status and dropdown columns. Says which boards it may change " +
      "and which hold customers' items (only the verified customer's own items are shown there). " +
      "Call this before searching or creating an item when you do not know the board's columns.",
    {},
    handle(async () => {
      const { boards, problems } = await allowedBoards();
      return {
        boards: boards.map(describeBoard),
        problems: problems.length ? problems : undefined,
        summary: boards.length
          ? `The assistant may use ${boards.length} board(s): ${boards.map(boardLabel).join(", ")}.`
          : "No monday.com board is enabled for the assistant yet.",
      };
    }),
  );
}

module.exports = { registerBoardTools };
