/**
 * Help Scout Docs (knowledge base) search. Needs the optional Docs API key: the
 * Docs API is a separate API with its own key, not the Inbox OAuth connection.
 * index.js registers this tool only when HELPSCOUT_DOCS_API_KEY is set.
 *
 *   helpscout_search_docs   GET /v1/search/articles → GET /v1/articles/{id} (best matches)
 *
 * @see https://developer.helpscout.com/docs-api/articles/search/
 * @see https://developer.helpscout.com/docs-api/articles/get/
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { handle, compact, htmlToText, truncate } = require("../lib/format");
const { docsGet } = require("../lib/client");

const MAX_RESULTS = 5;
const FULL_TEXT_RESULTS = 3;
const MAX_ARTICLE_CHARS = 3000;

function registerDocsTools(server) {
  server.tool(
    "helpscout_search_docs",
    "Search the merchant's Help Scout Docs (help center) for articles that answer the " +
      "customer's question. Returns the best matches with their link, and the text of the top " +
      "3 so you can answer from them. Only published articles; customers only get articles " +
      "from public collections.",
    {
      query: z
        .string()
        .describe('What the customer asked, in a few keywords, e.g. "change shipping address".'),
    },
    handle(async ({ query }, extra) => {
      const q = String(query ?? "").trim();
      if (!q) throw toolError("BAD_INPUT", "The search is empty. Pass a few keywords.");
      const staff = callerIdentity(extra).trust === "staff";

      const body = await docsGet("/v1/search/articles", {
        query: q.slice(0, 200),
        status: "published",
        visibility: staff ? "all" : "public",
        siteId: process.env.HELPSCOUT_DOCS_SITE_ID,
      });
      const items = (body?.articles?.items || []).slice(0, MAX_RESULTS);
      if (!items.length) {
        throw toolError(
          "NOT_FOUND",
          `No Help Scout Docs article matches "${q}". Try other keywords, or hand the customer ` +
            "over to the team.",
        );
      }

      const full = await Promise.all(
        items.slice(0, FULL_TEXT_RESULTS).map((item) =>
          docsGet(`/v1/articles/${item.id}`)
            .then((res) => res?.article || null)
            .catch(() => null),
        ),
      );

      const articles = items.map((item, i) =>
        compact({
          id: item.id,
          title: item.name,
          url: full[i]?.publicUrl || item.url,
          text: full[i]?.text
            ? truncate(htmlToText(full[i].text), MAX_ARTICLE_CHARS)
            : htmlToText(item.preview),
        }),
      );
      const count = body?.articles?.count ?? items.length;
      return {
        articles,
        summary:
          `Found ${count} article${count === 1 ? "" : "s"}; best match: "${articles[0].title}"` +
          (articles[0].url ? ` (${articles[0].url}).` : "."),
      };
    }),
  );
}

module.exports = { registerDocsTools };
