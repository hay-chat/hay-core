/**
 * Post-sale messaging rules (Mercado Livre "mensagens pós-venda").
 *
 * What Mercado Livre allows, and what this plugin does with it:
 *
 *  - The seller cannot start a conversation. The flow is always started by
 *    the buyer. The only seller-initiated path is "motivos para se comunicar"
 *    (action guide: fixed reasons, templates and a per-sale message cap),
 *    which exists to stop automated outreach. This plugin does NOT use it:
 *    the agent only replies to conversations the buyer started.
 *  - A conversation can be blocked (conversation_status.status "blocked");
 *    `BLOCKED_REASONS` explains each substatus. Nothing is sent while blocked.
 *  - From 2 Feb 2026 Brazil (MLB) and Chile (MLC) route messages through
 *    Mercado Livre's messaging agents: the reply goes `to` the site's agent
 *    user id, and conversations handled by agents report a
 *    `/conversations/{type}` path that the reply must be posted to. Only one
 *    message at a time may be sent to the agent, so this plugin waits for the
 *    buyer to write again before sending another reply (for every site, which
 *    also keeps the agent from looking like an automated sender).
 *  - At most 350 characters (see text-policy.js); reading a conversation with
 *    mark_as_read=false leaves the seller's unread state untouched.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/mensagens-post-venda
 * @see https://developers.mercadolivre.com.br/pt-br/mensagens-bloqueadas
 * @see https://developers.mercadolivre.com.br/pt-br/motivos-para-se-comunicar
 * @see https://developers.mercadolivre.com.br/pt-br/o-que-e-mensageria
 */

const { mlApi } = require("./client");
const { compact } = require("./format");

/** Messaging agent user id per site (docs table "IDs dos Agentes por país"). */
const AGENT_IDS = {
  MLC: "3020819166",
  MCO: "3037204123",
  MLM: "3037204279",
  MLA: "3037674934",
  MLB: "3037675074",
  MLU: "3037204685",
};
/** Sites where every reply goes to the agent (new messaging architecture). */
const AGENT_ROUTED_SITES = new Set(["MLB", "MLC"]);

/** Why a conversation is blocked, in words the agent can relay. */
const BLOCKED_REASONS = {
  blocked_by_time:
    "more than 30 days passed since the last message; it only reopens if the buyer writes again",
  blocked_by_buyer: "the buyer chose to block messages",
  blocked_by_mediation: "a mediation (claim) is open; talk to the buyer inside the claim",
  blocked_by_fulfillment:
    "it is a Mercado Livre Full sale: messaging opens once the package is delivered",
  blocked_by_payment: "the payment is not confirmed yet; it opens once the sale is paid",
  blocked_by_conversation_initiated_by_seller:
    "supermarket sale: the seller cannot start the conversation, only reply once the buyer writes",
  blocked_by_conversation_use_message_api:
    "the buyer already started the conversation; reply to it instead of using a contact reason",
  blocked_by_conversation_initiated_by_seller_limited:
    "Mercado Envios 2 sale: the seller can only start contact with a fixed reason in Mercado Livre",
  blocked_by_cancelled_order: "the sale is cancelled",
  blocked_by_cancelled_order_by_fraud: "the sale was cancelled for irregular behaviour",
  blocked_by_mediation_fbm: "a mediation is open on this Full sale",
  blocked_by_conversation_expired: "more than 18 months passed since the purchase",
  blocked_by_refund:
    "the order was (partially) refunded; it only reopens if the buyer sends a new message",
  blocked_by_claim_change_closed: "a product exchange is linked to the order",
  blocked_by_claim_change_open: "a product exchange is in progress for the order",
  blocked_by_deactivated_account: "the buyer or seller deleted their account",
  blocked_by_restrictions: "Mercado Livre restricted the buyer or the seller",
  blocked_by_cancelled_order_hidden: "the purchase could not be processed and was cancelled",
  blocked_by_message_pending_review: "the conversation is under review by Mercado Livre",
  blocked_by_return_to_buyer_fulfillment:
    "the item is being sent back to the buyer after a Full return review",
  blocked_by_ai_assistant: "Full sale handled by Mercado Livre's AI assistant",
  blocked_by_ai_assistant_expired: "the AI assistant conversation expired",
  blocked_by_ai_assistant_contact_closed: "the AI assistant conversation was closed",
  block_by_ai_assistant_initiated_by_seller_expired:
    "the seller-started AI assistant conversation expired",
  blocked_by_resale: "the sale includes a resale product",
  blocked_by_proximity_groceries: "immediate-delivery supermarket sale",
};

const PAGE = 25;

function messagePath(packId, sellerId) {
  return `/messages/packs/${encodeURIComponent(packId)}/sellers/${encodeURIComponent(sellerId)}`;
}

/**
 * "seller" or "buyer". Under the agent architecture the buyer's messages
 * arrive "from" the site's messaging agent, so anything not from the seller
 * is the buyer's side of the conversation.
 */
function senderRole(fromId, sellerId) {
  return String(fromId ?? "") === String(sellerId) ? "seller" : "buyer";
}

function messageDate(m) {
  return m.message_date?.created || m.message_date?.received || m.date_created || m.date || null;
}

function messageText(m) {
  if (typeof m.text === "string") return m.text;
  return m.text?.plain ?? "";
}

/**
 * The conversation of a pack, without marking anything read. Reads the first
 * page and, when there are more, the last page, so the latest messages are
 * always included.
 */
async function getConversation(packId, sellerId) {
  const path = messagePath(packId, sellerId);
  const query = { tag: "post_sale", mark_as_read: "false", limit: PAGE };
  const first = await mlApi("GET", path, { query });
  let messages = first?.messages || [];
  const total = Number(first?.paging?.total) || messages.length;
  if (total > messages.length) {
    const last = await mlApi("GET", path, { query: { ...query, offset: Math.max(total - PAGE, 0) } });
    const seen = new Set(messages.map((m) => m.id));
    messages = messages.concat((last?.messages || []).filter((m) => !seen.has(m.id)));
  }
  messages = messages
    .map((m) => ({
      id: m.id,
      role: senderRole(m.from?.user_id, sellerId),
      text: messageText(m),
      at: messageDate(m),
      status: m.status,
      moderation: m.message_moderation?.status,
      moderationReason: m.message_moderation?.reason,
      attachments: (m.message_attachments || []).length || null,
    }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const status = first?.conversation_status || {};
  return {
    status: status.status || "active",
    substatus: status.substatus || null,
    path: status.path || null,
    claimId: status.claim_id ? String(status.claim_id) : null,
    sellerMaxLength: Number(first?.seller_max_message_length) || null,
    total,
    messages,
  };
}

/**
 * Whether the seller may reply now, and why not. The plugin's rule on top of
 * Mercado Livre's: reply only to a buyer-started conversation whose latest
 * message is the buyer's.
 */
function replyCheck(conversation) {
  if (conversation.status === "blocked") {
    const why = BLOCKED_REASONS[conversation.substatus] || conversation.substatus || "unknown";
    return { canReply: false, reason: `Mercado Livre blocked this conversation: ${why}.` };
  }
  const visible = conversation.messages.filter((m) => m.status !== "rejected");
  if (!visible.some((m) => m.role === "buyer")) {
    return {
      canReply: false,
      reason:
        "The buyer has not written in this sale's conversation, and Mercado Livre does not let " +
        "the seller start one. The seller's team can contact the buyer from Mercado Livre with a " +
        "fixed contact reason (motivos para se comunicar), which Hay.chat does not send.",
    };
  }
  const latest = visible[visible.length - 1];
  if (latest.role === "seller") {
    return {
      canReply: false,
      reason:
        latest.status === "pending_review"
          ? "The seller's last message is still under Mercado Livre review. Wait for it."
          : "The latest message is already the seller's. Wait for the buyer to reply before " +
            "sending another (Mercado Livre allows one message at a time).",
    };
  }
  return { canReply: true, reason: null };
}

/** Where to POST a reply and whom to address it to. */
function replyRoute({ packId, sellerId, siteId, buyerId, conversationPath }) {
  const base = messagePath(packId, sellerId);
  const conversation = String(conversationPath || "").match(/\/conversations\/([^/?]+)/);
  const toAgent = Boolean(conversation) || AGENT_ROUTED_SITES.has(siteId);
  const to = toAgent ? AGENT_IDS[siteId] || null : buyerId;
  return {
    path: conversation ? `${base}/conversations/${conversation[1]}` : base,
    to,
  };
}

function conversationView(conversation) {
  const { canReply, reason } = replyCheck(conversation);
  return compact({
    status: conversation.status,
    substatus: conversation.substatus,
    blockedBecause:
      conversation.status === "blocked"
        ? BLOCKED_REASONS[conversation.substatus] || conversation.substatus
        : null,
    canReply,
    cannotReplyBecause: reason,
    maxReplyLength: Math.min(conversation.sellerMaxLength || 350, 350),
    claimId: conversation.claimId,
    totalMessages: conversation.total,
  });
}

module.exports = {
  AGENT_IDS,
  BLOCKED_REASONS,
  getConversation,
  replyCheck,
  replyRoute,
  conversationView,
  messagePath,
};
