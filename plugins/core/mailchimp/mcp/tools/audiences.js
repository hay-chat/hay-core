/**
 * mailchimp_list_audiences: which audiences (lists) a customer can join, with
 * whether each asks new contacts to confirm by email and its signup form link.
 *
 *   GET /lists
 *
 * @see https://mailchimp.com/developer/marketing/api/lists/list/
 */

const { handle, shapeAudience } = require("../lib/format");
const { listAudiences } = require("../lib/mailchimp");

function registerAudienceTools(server) {
  server.tool(
    "mailchimp_list_audiences",
    "List the Mailchimp audiences (mailing lists) of this account: name, number of contacts, " +
      "whether new subscribers must confirm by email (double opt-in) and the signup form link. " +
      "Use it to tell a customer which newsletters exist, or to pick the audience for " +
      "mailchimp_subscribe_contact when there is more than one.",
    {},
    handle(async () => {
      const { lists, total } = await listAudiences();
      const audiences = lists.map(shapeAudience);
      const defaultName = (process.env.MAILCHIMP_DEFAULT_AUDIENCE || "").trim();
      return {
        audiences,
        ...(total > lists.length ? { more: total - lists.length } : {}),
        ...(defaultName ? { defaultAudience: defaultName } : {}),
        summary: audiences.length
          ? `${audiences.length} audience${audiences.length === 1 ? "" : "s"}: ` +
            audiences.map((a) => a.name).join(", ") +
            "."
          : "This Mailchimp account has no audience yet.",
      };
    }),
  );
}

module.exports = { registerAudienceTools };
