/**
 * Help Center tool: answer from the merchant's published Intercom articles.
 *
 *   intercom_search_help_articles   GET /articles/search?phrase=…&state=published
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact, htmlToText, isoTime, truncate } = require("../lib/format");
const { intercom } = require("../lib/client");

const MAX_RESULTS = 5;
const MAX_ARTICLE_CHARS = 3000;
const MAX_PHRASE_CHARS = 500;

function registerArticleTools(server) {
  server.tool(
    "intercom_search_help_articles",
    "Search the merchant's published Intercom Help Center articles and return the best " +
      `matches (up to ${MAX_RESULTS}) with their text and public link, to answer how-to and ` +
      "policy questions from the merchant's own documentation. Quote or summarise the text and " +
      "share the link.",
    {
      query: z
        .string()
        .describe(
          'A few words about the question, e.g. "change delivery address" or "refund policy".',
        ),
    },
    handle(async ({ query }) => {
      const phrase = String(query || "")
        .trim()
        .slice(0, MAX_PHRASE_CHARS);
      if (!phrase) throw toolError("BAD_INPUT", "Give a few words to search the Help Center for.");

      const result = await intercom("GET", "/articles/search", {
        query: { phrase, state: "published", per_page: MAX_RESULTS },
      });
      // No results come back as `data: []`, results as `data: { articles: [...] }`.
      const articles = Array.isArray(result?.data?.articles) ? result.data.articles : [];
      if (!articles.length) {
        throw toolError(
          "NOT_FOUND",
          `No published Help Center article matches "${phrase}". Try other words, or tell the ` +
            "customer you will check with the team.",
        );
      }

      const shaped = articles.slice(0, MAX_RESULTS).map((a) =>
        compact({
          id: String(a.id),
          title: a.title,
          description: a.description,
          url: a.url,
          text: truncate(htmlToText(a.body), MAX_ARTICLE_CHARS),
          updatedAt: isoTime(a.updated_at),
        }),
      );
      return {
        articles: shaped,
        ...(result?.total_count > shaped.length
          ? { moreResults: result.total_count - shaped.length }
          : {}),
        summary: `Found ${shaped.length} article${shaped.length === 1 ? "" : "s"}: ${shaped
          .map((a) => a.title)
          .join("; ")}.`,
      };
    }),
  );
}

module.exports = { registerArticleTools };
