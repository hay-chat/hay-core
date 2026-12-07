/**
 * Inbox tool: which Help Scout inboxes a hand-off can go to.
 *
 *   helpscout_list_mailboxes   GET /v2/mailboxes
 *
 * @see https://developer.helpscout.com/mailbox-api/endpoints/inboxes/list/
 */

const { handle } = require("../lib/format");
const { listMailboxes } = require("../lib/helpscout");

function registerMailboxTools(server) {
  server.tool(
    "helpscout_list_mailboxes",
    "List the Help Scout inboxes (mailboxes) the connection can use, with their name and " +
      "email. Use it to pick the inbox for helpscout_create_conversation when there are several.",
    {},
    handle(async () => {
      const mailboxes = await listMailboxes();
      const configured = (process.env.HELPSCOUT_DEFAULT_MAILBOX || "").trim();
      return {
        mailboxes,
        ...(configured ? { defaultInbox: configured } : {}),
        summary: mailboxes.length
          ? `Inboxes: ${mailboxes.map((m) => m.name).join(", ")}.`
          : "The connected Help Scout user cannot access any inbox.",
      };
    }),
  );
}

module.exports = { registerMailboxTools };
