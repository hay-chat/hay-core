/**
 * Pre-sale questions on the seller's listings.
 *
 *   mercadolivre_list_questions    GET /questions/search?seller_id=…&status=…&api_version=4
 *   mercadolivre_get_question      GET /questions/{id} + item + description + earlier answers
 *   mercadolivre_answer_question   POST /answers                        (public, permanent)
 *
 * Questions are public on the listing and carry no buyer contact data, so
 * reading them needs no identity check. An answer is public, published as the
 * seller and cannot be edited: only the seller's own team (core's "staff"
 * identity) may post one, core always holds it for approval (tool-risk
 * `destructive`), and the tool refuses anything but an UNANSWERED question,
 * contact data and links (see lib/text-policy.js), and never retries a failed
 * POST.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciamento-perguntas-respostas
 */

const { z } = require("zod");
const { mlApi, MlApiError } = require("../lib/client");
const { getSeller } = require("../lib/account");
const { getItems, getDescription, summarizeItem } = require("../lib/items");
const { checkAnswerText } = require("../lib/text-policy");
const { isStaff } = require("../lib/sales");
const { ok, fail, toolError, compact, numericId, itemId, READ, WRITE } = require("../lib/format");

const QUESTION_STATUS = {
  UNANSWERED: "waiting for an answer",
  ANSWERED: "answered",
  CLOSED_UNANSWERED: "listing closed before it was answered",
  UNDER_REVIEW: "under review by Mercado Livre",
  BANNED: "removed by Mercado Livre moderation",
  DELETED: "deleted",
  DISABLED: "disabled",
};

const STATUS_WORDS = {
  unanswered: "UNANSWERED",
  pending: "UNANSWERED",
  open: "UNANSWERED",
  answered: "ANSWERED",
  all: null,
};

function questionView(q, itemsById) {
  const item = itemsById?.get(q.item_id);
  return compact({
    id: String(q.id),
    itemId: q.item_id,
    itemTitle: item?.title || null,
    text: q.text,
    askedAt: q.date_created,
    status: q.status,
    statusText: QUESTION_STATUS[q.status] || q.status,
    onHold: q.hold || null,
    suspectedSpam: q.suspected_spam || null,
    answer: q.answer?.text
      ? compact({ text: q.answer.text, status: q.answer.status, at: q.answer.date_created })
      : null,
  });
}

async function getOwnQuestion(rawId) {
  const id = numericId(rawId);
  if (!id) {
    throw toolError("BAD_INPUT", `"${rawId}" is not a question id. Use the id from mercadolivre_list_questions.`);
  }
  const [seller, question] = await Promise.all([
    getSeller(),
    mlApi("GET", `/questions/${id}`, { query: { api_version: 4 } }).catch((err) => {
      if (err instanceof MlApiError && (err.status === 404 || err.status === 400)) {
        throw toolError("NOT_FOUND", `Question ${id} does not exist. List them with mercadolivre_list_questions.`);
      }
      throw err;
    }),
  ]);
  if (String(question.seller_id) !== seller.id) {
    throw toolError("NOT_FOUND", `Question ${id} is not on one of this seller's listings.`);
  }
  return { seller, question };
}

function registerQuestionTools(server) {
  server.registerTool(
    "mercadolivre_list_questions",
    {
      description:
        "List buyers' pre-sale questions on the seller's Mercado Livre listings, newest first, " +
        "with the listing title. Default: questions still waiting for an answer. Filter by " +
        "listing (id or link). Then open one with mercadolivre_get_question.",
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe("unanswered (default), answered or all."),
        item: z.string().optional().describe("Only this listing: its id (MLB…) or link."),
        limit: z.number().int().min(1).max(20).optional().describe("How many (default 10)."),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        const seller = await getSeller();
        const statusKey = String(args.status || "unanswered").trim().toLowerCase();
        const status = Object.prototype.hasOwnProperty.call(STATUS_WORDS, statusKey)
          ? STATUS_WORDS[statusKey]
          : statusKey.toUpperCase();
        const listing = args.item ? itemId(args.item) : null;
        if (args.item && !listing) {
          throw toolError("BAD_INPUT", `"${args.item}" is not a listing id or link (e.g. MLB1234567890).`);
        }
        const limit = args.limit || 10;
        const res = await mlApi("GET", "/questions/search", {
          query: {
            seller_id: seller.id,
            item: listing,
            status: status || undefined,
            api_version: 4,
            sort_fields: "date_created",
            sort_types: "DESC",
            limit,
          },
        });
        const questions = res?.questions || [];
        const items = await getItems(questions.map((q) => q.item_id));
        const byId = new Map(items.map((i) => [i.id, i]));
        const total = Number(res?.total) || questions.length;
        return ok({
          total,
          questions: questions.map((q) => questionView(q, byId)),
          summary: total
            ? `${total} question(s)${status ? ` ${QUESTION_STATUS[status] || status}` : ""}` +
              `${total > questions.length ? `, showing the newest ${questions.length}` : ""}.`
            : "No questions found.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mercadolivre_get_question",
    {
      description:
        "Open a pre-sale question with everything needed to answer it: the listing's price, " +
        "stock, status, shipping, warranty, attributes, variations and description, plus the " +
        "seller's earlier answers on the same listing (to stay consistent).",
      inputSchema: {
        question_id: z.string().describe("The question id from mercadolivre_list_questions."),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        const { question } = await getOwnQuestion(args.question_id);
        const [items, description, earlier] = await Promise.all([
          getItems([question.item_id]),
          getDescription(question.item_id),
          mlApi("GET", "/questions/search", {
            query: {
              item: question.item_id,
              status: "ANSWERED",
              api_version: 4,
              sort_fields: "date_created",
              sort_types: "DESC",
              limit: 5,
            },
          }).catch(() => null),
        ]);
        const item = items[0];
        return ok(
          compact({
            question: questionView(question),
            item: item ? compact({ ...summarizeItem(item, { full: true }), description }) : null,
            earlierAnswers: (earlier?.questions || [])
              .filter((q) => String(q.id) !== String(question.id) && q.answer?.text)
              .map((q) => ({ question: q.text, answer: q.answer.text })),
            next:
              question.status === "UNANSWERED"
                ? "Answer with mercadolivre_answer_question (public, cannot be edited; max 2,000 " +
                  "characters, no contact details or links). If unsure, hand off to the team."
                : null,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mercadolivre_answer_question",
    {
      description:
        "Publish the seller's answer to a pre-sale question (WRITE, public on the listing, " +
        "cannot be edited). Only the seller's own team can use it, and a person approves " +
        "every answer before it is published. Only for questions still waiting for an answer. Max 2,000 " +
        "characters; no emails, phone numbers, links or other contact details. Base the answer " +
        "on mercadolivre_get_question; never guess stock, prices or delivery times.",
      inputSchema: {
        question_id: z.string().describe("The question id."),
        text: z.string().describe("The answer, in the buyer's language."),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        if (!isStaff(extra)) {
          throw toolError(
            "PRECONDITION",
            "Only the seller's own team can publish answers on Mercado Livre listings. Nothing " +
              "was posted; hand off to the team.",
            { details: { reason: "STAFF_ONLY" } },
          );
        }
        const text = checkAnswerText(args.text);
        const { question } = await getOwnQuestion(args.question_id);
        if (question.status !== "UNANSWERED") {
          throw toolError(
            "PRECONDITION",
            `Question ${question.id} is ${QUESTION_STATUS[question.status] || question.status}; it ` +
              "cannot be answered." +
              (question.answer?.text ? ` Current answer: "${question.answer.text}"` : ""),
            { details: { status: question.status } },
          );
        }
        try {
          await mlApi("POST", "/answers", { body: { question_id: Number(question.id), text } });
        } catch (err) {
          if (err instanceof MlApiError && err.status === 400) {
            throw toolError(
              "PROVIDER_REFUSED",
              `Mercado Livre refused the answer: ${err.providerText || "invalid answer"}. Check ` +
                "the question with mercadolivre_get_question before trying again.",
            );
          }
          throw err;
        }
        return ok({
          questionId: String(question.id),
          answered: true,
          text,
          summary: `Answered question ${question.id} on listing ${question.item_id}. The answer is public.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerQuestionTools };
