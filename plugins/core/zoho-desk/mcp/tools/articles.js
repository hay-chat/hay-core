/**
 * Knowledge tools — answer from the knowledge base before handing off.
 *
 *   zoho_desk_search_articles  GET /articles/search?_all= → GET /articles/{id} (answer)
 *
 * Only published articles open to everyone (permission ALL) are returned:
 * drafts and articles meant for agents or registered users must not be read
 * out to a visitor.
 * Docs: https://desk.zoho.com/DeskAPIDocument#Search#Search_SearchArticles
 *       https://desk.zoho.com/DeskAPIDocument#Articles#Articles_Getarticle
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { zdApi, dataOf } = require("../lib/client");
const { handle, htmlToText, truncate } = require("../lib/format");

const PUBLISHED = "published";
const PUBLIC = "ALL";

/**
 * Zoho Desk search value for a question: the phrase itself, then each word of
 * 3+ letters as a prefix ("reset password" → "reset password,reset*,password*").
 * Comma-separated values are alternatives; a trailing * is the only wildcard
 * string fields support, and a search needs at least 3 characters.
 */
function searchTerm(query) {
  const phrase = query.replace(/[,*]/g, " ").replace(/\s+/g, " ").trim();
  const words = [...new Set(phrase.split(" ").filter((w) => w.length >= 3))].slice(0, 6);
  return [phrase, ...words.map((w) => `${w}*`)].join(",");
}

function registerArticleTools(server) {
  server.tool(
    "zoho_desk_search_articles",
    "Search the Zoho Desk knowledge base (help center articles) by keywords and return the " +
      "full text of the best public matches, with a link the customer can open. Use it to " +
      "answer a how-to or policy question before opening a ticket.",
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
      if (term.replace(/[\s,*]/g, "").length < 3) {
        throw toolError("BAD_INPUT", "Give a few keywords (at least 3 letters) to search for.");
      }
      const res = await zdApi("GET", "/articles/search", {
        query: { _all: searchTerm(term), sortBy: "relevance", limit: 20 },
      });
      const visible = dataOf(res).filter(
        (a) => String(a.status).toLowerCase() === PUBLISHED && a.permission === PUBLIC,
      );
      if (!visible.length) {
        return {
          found: false,
          message:
            `No public help article matches "${term}". Try other words, or open a ticket with ` +
            "zoho_desk_create_ticket if the customer needs the team.",
        };
      }
      const max = Math.min(Math.max(limit ?? 3, 1), 5);
      const top = visible.slice(0, max);
      const full = await Promise.all(top.map((a) => zdApi("GET", `/articles/${a.id}`)));
      return {
        found: true,
        articles: top.map((a, i) => ({
          id: a.id,
          title: a.title,
          category: a.category?.name ?? undefined,
          url: a.portalUrl ?? full[i]?.portalUrl ?? undefined,
          text: truncate(htmlToText(full[i]?.answer) || a.summary || "", 3000),
          updatedAt: a.modifiedTime ?? undefined,
        })),
        more: visible.length > max ? visible.length - max : 0,
      };
    }),
  );
}

module.exports = { registerArticleTools, searchTerm };
