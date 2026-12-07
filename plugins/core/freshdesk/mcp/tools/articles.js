/**
 * Knowledge tools — answer from the help center before handing off.
 *
 *   freshdesk_search_articles  GET /search/solutions?term=
 *
 * Only published articles (status 2) in folders visible to all users
 * (folder_visibility 1) are returned: drafts and articles meant for agents,
 * logged-in users or selected companies must not be read out to a visitor.
 * Docs: https://developers.freshdesk.com/api/#solution_article_attributes
 *       https://developers.freshdesk.com/api/#solution_folder_attributes (visibility values)
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { fdApi, baseUrl } = require("../lib/client");
const { handle } = require("../lib/format");
const { htmlToText, truncate } = require("../lib/freshdesk");

const PUBLISHED = 2;
const VISIBLE_TO_ALL = 1;

function registerArticleTools(server) {
  server.tool(
    "freshdesk_search_articles",
    "Search the Freshdesk help center (solution articles) by keywords and return the full text " +
      "of the best public matches, with a link the customer can open. Use it to answer a " +
      "how-to or policy question before opening a ticket.",
    {
      query: z.string().describe("Keywords from the question, e.g. 'reset password'."),
      limit: z
        .number()
        .int()
        .optional()
        .describe("How many articles to return (default 3, max 5)."),
    },
    handle(async ({ query, limit }) => {
      const term = query.trim();
      if (!term) throw toolError("BAD_INPUT", "Give a few keywords to search for.");
      const res = await fdApi("GET", "/search/solutions", { query: { term } });
      const visible = (Array.isArray(res) ? res : []).filter(
        (a) => a.status === PUBLISHED && a.folder_visibility === VISIBLE_TO_ALL,
      );
      const max = Math.min(Math.max(limit ?? 3, 1), 5);
      if (!visible.length) {
        return {
          found: false,
          message:
            `No public help article matches "${term}". Try other words, or open a ticket with ` +
            "freshdesk_create_ticket if the customer needs the team.",
        };
      }
      const portal = baseUrl();
      return {
        found: true,
        articles: visible.slice(0, max).map((a) => ({
          id: a.id,
          title: a.title,
          category: a.category_name ?? undefined,
          folder: a.folder_name ?? undefined,
          url: `${portal}/support/solutions/articles/${a.id}`,
          text: truncate(a.description_text ?? htmlToText(a.description), 3000),
          updatedAt: a.updated_at ?? undefined,
        })),
        more: visible.length > max ? visible.length - max : 0,
      };
    }),
  );
}

module.exports = { registerArticleTools };
