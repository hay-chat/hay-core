/**
 * Post-sale messages, within Mercado Livre's rules (see lib/messaging.js).
 *
 *   mercadolivre_get_messages   GET /messages/packs/{pack}/sellers/{seller}?tag=post_sale&mark_as_read=false
 *                               | GET /messages/unread?role=seller&tag=post_sale (seller's team)
 *   mercadolivre_send_message   POST /messages/packs/{pack}/sellers/{seller}[/conversations/{type}]?tag=post_sale
 *
 * No attachments, and no seller-initiated contact ("motivos para se
 * comunicar"): the agent only replies in a conversation the buyer started,
 * one message per buyer message.
 *
 * Sending is for the seller's own team (staff) only. The sale number and the
 * buyer's (public) nickname are typed claims, not proof, and Mercado Livre
 * shares no email/phone core could verify the buyer by; a message posted in
 * the seller's name in the buyer-seller thread is a write on an existing
 * record, so a chat visitor can never trigger it.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/mensagens-post-venda
 * @see https://developers.mercadolivre.com.br/pt-br/mensagens-pendentes
 */

const { z } = require("zod");
const { mlApi, MlApiError } = require("../lib/client");
const { getSeller } = require("../lib/account");
const {
  resolveSale,
  assertBuyerAccess,
  isStaff,
  BUYER_NICKNAME_HINT,
  SALE_NUMBER_HINT,
} = require("../lib/sales");
const {
  getConversation,
  replyCheck,
  replyRoute,
  conversationView,
} = require("../lib/messaging");
const { checkMessageText, MESSAGE_MAX } = require("../lib/text-policy");
const { ok, fail, toolError, compact, READ, WRITE } = require("../lib/format");

const MAX_SHOWN = 20;

const STAFF_ONLY_SEND =
  "Only the seller's team can send a message to the buyer on Mercado Livre. Nothing was sent. " +
  "Answer the customer here in the chat, or hand off to the team.";

/** Pack id for messaging: the pack, or the order id when the sale has none (per the docs). */
const messagingPackId = (sale) => sale.packId || String(sale.orders[0].id);

/** The sent message's status, whichever shape the POST answers with. */
function sentStatus(data) {
  const message = data?.messages?.[0] || data || {};
  return {
    id: message.id || message.message_id || null,
    status: message.status || null,
    moderation: message.message_moderation?.status || message.moderation?.status || null,
    moderationReason: message.message_moderation?.reason || message.moderation?.reason || null,
  };
}

function registerMessageTools(server) {
  server.registerTool(
    "mercadolivre_get_messages",
    {
      description:
        "Read the post-sale conversation between the buyer and the seller for a sale (without " +
        "marking it read): the latest messages, whether the conversation is blocked and why, " +
        "and whether the seller can reply now. With no sale, the seller's team gets the sales " +
        "with unread buyer messages.",
      inputSchema: {
        order_id: z.string().optional().describe(SALE_NUMBER_HINT),
        buyer_nickname: z.string().optional().describe(BUYER_NICKNAME_HINT),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const seller = await getSeller();
        if (!args.order_id) {
          if (!isStaff(extra)) {
            throw toolError(
              "PRECONDITION",
              "Ask the buyer for the sale number (Minhas compras) and their Mercado Livre nickname.",
            );
          }
          const res = await mlApi("GET", "/messages/unread", {
            query: { role: "seller", tag: "post_sale" },
          });
          const unread = (res?.results || []).map((r) => {
            const pack = String(r.resource || "").match(/\/packs\/(\d+)/);
            return { saleNumber: pack ? pack[1] : r.resource, unreadMessages: r.count };
          });
          return ok({
            unread,
            summary: unread.length
              ? `${unread.length} sale(s) with unread buyer messages. Open one with order_id.`
              : "No unread buyer messages.",
          });
        }

        const sale = await resolveSale(args.order_id);
        await assertBuyerAccess(extra, sale, args.buyer_nickname);
        const conversation = await getConversation(messagingPackId(sale), seller.id);
        const shown = conversation.messages.slice(-MAX_SHOWN);
        return ok(
          compact({
            saleNumber: sale.ref,
            conversation: conversationView(conversation),
            messages: shown.map((m) =>
              compact({
                from: m.role,
                text: m.text,
                at: m.at,
                status: m.status,
                moderation: m.moderation && m.moderation !== "clean" ? m.moderation : null,
                moderationReason: m.moderationReason && m.moderationReason !== "none" ? m.moderationReason : null,
                attachments: m.attachments,
              }),
            ),
            olderMessagesNotShown:
              conversation.messages.length > shown.length
                ? conversation.messages.length - shown.length
                : null,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mercadolivre_send_message",
    {
      description:
        "Reply to the buyer in a sale's post-sale conversation on Mercado Livre (WRITE). Only " +
        "when the buyer wrote last and the conversation is not blocked: Mercado Livre does not " +
        "let sellers start conversations, and allows one message at a time. Max 350 characters, " +
        "Latin-1 text (no emoji), no emails, payment or social links, no attachments. Read the " +
        "conversation with mercadolivre_get_messages first. For the seller's own team only; " +
        "a customer in the chat cannot have a message sent.",
      inputSchema: {
        order_id: z.string().describe(SALE_NUMBER_HINT),
        text: z.string().describe(`The reply, at most ${MESSAGE_MAX} characters.`),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        // Checked before Mercado Livre is asked, so nothing depends on whether the sale exists.
        if (!isStaff(extra)) throw toolError("PRECONDITION", STAFF_ONLY_SEND);
        const preliminary = checkMessageText(args.text);
        const [seller, sale] = await Promise.all([getSeller(), resolveSale(args.order_id)]);
        const packId = messagingPackId(sale);
        const conversation = await getConversation(packId, seller.id);
        const check = replyCheck(conversation);
        if (!check.canReply) {
          throw toolError("PRECONDITION", `${check.reason} Nothing was sent.`, {
            details: compact({ status: conversation.status, substatus: conversation.substatus }),
          });
        }
        const text = checkMessageText(preliminary, conversation.sellerMaxLength || MESSAGE_MAX);
        const siteId = sale.orders[0]?.context?.site || seller.siteId;
        const route = replyRoute({
          packId,
          sellerId: seller.id,
          siteId,
          buyerId: sale.buyerId,
          conversationPath: conversation.path,
        });
        if (!route.to) {
          throw toolError(
            "INTERNAL",
            `Cannot tell whom to address the reply to on site ${siteId}. Hand off to the team.`,
          );
        }

        let res;
        try {
          res = await mlApi("POST", route.path, {
            query: { tag: "post_sale" },
            body: { from: { user_id: seller.id }, to: { user_id: route.to }, text },
            withStatus: true,
          });
        } catch (err) {
          if (err instanceof MlApiError && [403, 409, 451].includes(err.status)) {
            throw toolError(
              "PRECONDITION",
              `Mercado Livre did not accept the message: ${err.providerText || `HTTP ${err.status}`}. ` +
                "Nothing was sent. Check the conversation with mercadolivre_get_messages.",
              { details: { status: err.status } },
            );
          }
          throw err;
        }

        const sent = sentStatus(res.data);
        const underReview = res.status === 202 || sent.status === "pending_review";
        const moderated =
          ["moderated", "rejected"].includes(String(sent.status).toLowerCase()) ||
          ["rejected", "moderated"].includes(String(sent.moderation).toLowerCase());
        return ok(
          compact({
            saleNumber: sale.ref,
            messageId: sent.id,
            status: sent.status,
            moderationReason: sent.moderationReason,
            text,
            summary: moderated
              ? `Mercado Livre moderated the message${sent.moderationReason ? ` (${sent.moderationReason})` : ""}; the buyer will not see it. Do not resend the same text.`
              : underReview
                ? "Sent; Mercado Livre is reviewing it before the buyer sees it."
                : "Sent to the buyer on Mercado Livre.",
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerMessageTools };
