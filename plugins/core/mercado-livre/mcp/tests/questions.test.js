/**
 * Pre-sale question and listing tools against a mocked Mercado Livre API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, STAFF, ANON } = require("./harness");
const F = require("./fixtures");
const { registerQuestionTools } = require("../tools/questions");
const { registerItemTools, titleMatches } = require("../tools/items");
const { resetAccountCache } = require("../lib/account");

let server;
const realFetch = global.fetch;

beforeEach(() => {
  process.env.MERCADOLIVRE_ACCESS_TOKEN = "APP_USR-test";
  resetAccountCache();
  server = createFakeServer();
  registerQuestionTools(server);
  registerItemTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.MERCADOLIVRE_ACCESS_TOKEN;
});

const QID = "11436370259";
const meRoute = { path: "/users/me", reply: () => F.me };
const itemsRoute = { path: "/items", reply: () => [{ code: 200, body: F.item() }] };
const descriptionRoute = {
  path: `/items/${F.item().id}/description`,
  reply: () => ({ plain_text: "Camiseta 100% algodão." }),
};

describe("mercadolivre_list_questions", () => {
  it("lists unanswered questions newest first with listing titles", async () => {
    const { calls } = mockFetch([
      meRoute,
      { path: "/questions/search", reply: () => ({ total: 1, questions: [F.question()] }) },
      itemsRoute,
    ]);
    const res = await server.call("mercadolivre_list_questions", {});
    expect(res.isError).toBe(false);
    expect(res.data.questions[0]).toMatchObject({
      id: QID,
      itemTitle: "Camiseta Basica Preta",
      text: "Tem no tamanho G?",
      statusText: "waiting for an answer",
    });
    expect(res.text).not.toContain("419067349");
    const search = calls.find((c) => c.path === "/questions/search");
    expect(search.query.get("seller_id")).toBe(String(F.SELLER_ID));
    expect(search.query.get("status")).toBe("UNANSWERED");
    expect(search.query.get("api_version")).toBe("4");
    expect(search.query.get("sort_types")).toBe("DESC");
  });

  it("filters by a listing link and 'all' drops the status filter", async () => {
    const { calls } = mockFetch([
      meRoute,
      { path: "/questions/search", reply: () => ({ total: 0, questions: [] }) },
    ]);
    const res = await server.call("mercadolivre_list_questions", {
      status: "all",
      item: "https://produto.mercadolivre.com.br/MLB-2608564035-camiseta-_JM",
    });
    expect(res.data.summary).toBe("No questions found.");
    const search = calls.find((c) => c.path === "/questions/search");
    expect(search.query.get("item")).toBe("MLB2608564035");
    expect(search.query.has("status")).toBe(false);
  });
});

describe("mercadolivre_get_question", () => {
  it("returns the question with listing context and earlier answers", async () => {
    mockFetch([
      meRoute,
      { path: `/questions/${QID}`, reply: () => F.question() },
      itemsRoute,
      descriptionRoute,
      {
        path: "/questions/search",
        reply: () => ({
          questions: [
            F.question({ id: 1, status: "ANSWERED", text: "Serve P?", answer: { text: "Sim, temos P." } }),
          ],
        }),
      },
    ]);
    const res = await server.call("mercadolivre_get_question", { question_id: QID });
    expect(res.isError).toBe(false);
    expect(res.data.item).toMatchObject({
      price: "50 BRL",
      availableQuantity: 7,
      freeShipping: true,
      description: "Camiseta 100% algodão.",
    });
    expect(res.data.item.variations[0]).toMatchObject({ options: "Tamanho: M", availableQuantity: 3 });
    expect(res.data.earlierAnswers).toEqual([{ question: "Serve P?", answer: "Sim, temos P." }]);
  });

  it("does not open a question on another seller's listing", async () => {
    mockFetch([meRoute, { path: `/questions/${QID}`, reply: () => F.question({ seller_id: 999 }) }]);
    const res = await server.call("mercadolivre_get_question", { question_id: QID });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("maps a missing question to NOT_FOUND", async () => {
    mockFetch([meRoute, { path: `/questions/${QID}`, reply: () => ({ status: 404, body: { message: "not found" } }) }]);
    const res = await server.call("mercadolivre_get_question", { question_id: QID });
    expect(res.error.code).toBe("NOT_FOUND");
  });
});

describe("mercadolivre_answer_question", () => {
  it("publishes nothing unless the seller's own team is asking", async () => {
    const { calls } = mockFetch([
      meRoute,
      { path: `/questions/${QID}`, reply: () => F.question() },
      { method: "POST", path: "/answers", reply: () => ({ id: Number(QID), status: "ANSWERED" }) },
    ]);
    for (const caller of [undefined, ANON, { _meta: { "chat.hay/customer": { trust: "verified", email: "a@b.c" } } }]) {
      const res = await server.call("mercadolivre_answer_question", { question_id: QID, text: "Temos sim." }, caller);
      expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "STAFF_ONLY" } });
    }
    expect(calls).toHaveLength(0);
  });

  it("posts the answer to an unanswered question", async () => {
    const { calls } = mockFetch([
      meRoute,
      { path: `/questions/${QID}`, reply: () => F.question() },
      { method: "POST", path: "/answers", reply: () => ({ id: Number(QID), status: "ANSWERED" }) },
    ]);
    const res = await server.call("mercadolivre_answer_question", {
      question_id: QID,
      text: "  Olá! Temos sim no tamanho G — é só escolher na variação.  ",
    }, STAFF);
    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.method === "POST");
    expect(post.body).toEqual({
      question_id: Number(QID),
      text: "Olá! Temos sim no tamanho G - é só escolher na variação.",
    });
  });

  it("refuses an already answered question and does not post", async () => {
    const { calls } = mockFetch([
      meRoute,
      { path: `/questions/${QID}`, reply: () => F.question({ status: "ANSWERED", answer: { text: "Sim" } }) },
    ]);
    const res = await server.call("mercadolivre_answer_question", { question_id: QID, text: "Temos sim." }, STAFF);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { status: "ANSWERED" } });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses contact details and links before calling the API", async () => {
    const { calls } = mockFetch([]);
    for (const text of ["Chama no contato@loja.com.br", "Veja em www.loja.com.br/camisetas"]) {
      const res = await server.call("mercadolivre_answer_question", { question_id: QID, text }, STAFF);
      expect(res.error.code).toBe("BAD_INPUT");
    }
    const long = await server.call("mercadolivre_answer_question", { question_id: QID, text: "a".repeat(2001) }, STAFF);
    expect(long.error).toMatchObject({ code: "BAD_INPUT", details: { max: 2000 } });
    expect(calls).toHaveLength(0);
  });

  it("never retries a failed POST: OUTCOME_UNKNOWN", async () => {
    let posts = 0;
    mockFetch([
      meRoute,
      { path: `/questions/${QID}`, reply: () => F.question() },
      {
        method: "POST",
        path: "/answers",
        reply: () => {
          posts += 1;
          return { status: 500, body: { message: "internal_error" } };
        },
      },
    ]);
    const res = await server.call("mercadolivre_answer_question", { question_id: QID, text: "Temos sim." }, STAFF);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts).toBe(1);
  });

  it("explains a refusal by Mercado Livre", async () => {
    mockFetch([
      meRoute,
      { path: `/questions/${QID}`, reply: () => F.question() },
      { method: "POST", path: "/answers", reply: () => ({ status: 400, body: { error: "invalid_question", message: "A pergunta é inválida." } }) },
    ]);
    const res = await server.call("mercadolivre_answer_question", { question_id: QID, text: "Temos sim." }, STAFF);
    expect(res.error.code).toBe("PROVIDER_REFUSED");
    expect(res.error.message).toContain("A pergunta é inválida.");
  });
});

describe("mercadolivre_get_item", () => {
  it("opens a listing by link with variations and description", async () => {
    const { calls } = mockFetch([meRoute, itemsRoute, descriptionRoute]);
    const res = await server.call("mercadolivre_get_item", {
      item: "https://produto.mercadolivre.com.br/MLB-2608564035-camiseta-basica-_JM",
    });
    expect(res.isError).toBe(false);
    expect(res.data.item).toMatchObject({ id: "MLB2608564035", statusText: "active (on sale)", sku: "CAM" });
    expect(calls.find((c) => c.path === "/items").query.get("ids")).toBe("MLB2608564035");
  });

  it("finds by SKU through the seller's items search", async () => {
    const { calls } = mockFetch([
      meRoute,
      { path: `/users/${F.SELLER_ID}/items/search`, reply: () => ({ results: ["MLB2608564035"] }) },
      itemsRoute,
      descriptionRoute,
    ]);
    const res = await server.call("mercadolivre_get_item", { sku: "CAM" });
    expect(res.data.item.id).toBe("MLB2608564035");
    expect(calls.find((c) => c.path.endsWith("/items/search")).query.get("seller_sku")).toBe("CAM");
  });

  it("filters a title search by the words given and returns several matches", async () => {
    mockFetch([
      meRoute,
      { path: `/users/${F.SELLER_ID}/items/search`, reply: () => ({ results: ["MLB1", "MLB2", "MLB3"] }) },
      {
        path: "/items",
        reply: () => [
          { code: 200, body: F.item({ id: "MLB1", title: "Camiseta Preta Básica" }) },
          { code: 200, body: F.item({ id: "MLB2", title: "Camiseta Branca" }) },
          { code: 200, body: F.item({ id: "MLB3", title: "Camiseta preta gola V" }) },
        ],
      },
    ]);
    const res = await server.call("mercadolivre_get_item", { query: "camiseta PRETA" });
    expect(res.data.matches.map((m) => m.id)).toEqual(["MLB1", "MLB3"]);
  });

  it("says when nothing matches", async () => {
    mockFetch([meRoute, { path: `/users/${F.SELLER_ID}/items/search`, reply: () => ({ results: [] }) }]);
    const res = await server.call("mercadolivre_get_item", { query: "sapato" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("does not show another seller's listing", async () => {
    mockFetch([meRoute, { path: "/items", reply: () => [{ code: 200, body: F.item({ seller_id: 1 }) }] }]);
    const res = await server.call("mercadolivre_get_item", { item: "MLB2608564035" });
    expect(res.error.code).toBe("NOT_FOUND");
  });

  it("matches titles accent- and case-insensitively", () => {
    expect(titleMatches("Camiseta Básica", "basica camiseta")).toBe(true);
    expect(titleMatches("Camiseta", "calça")).toBe(false);
  });
});
