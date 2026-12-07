/**
 * Claims (reclamações / mediações) and returns (devoluções). Read only: the
 * seller's actions on a claim (refund, return label, evidence, messages to
 * the mediator) stay in Mercado Livre with the seller's team.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciar-reclamacoes
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciar-devolucoes
 */

const { mlApi, mlGetOptional } = require("./client");
const { compact } = require("./format");

const BASE = "/post-purchase/v1/claims";

const CLAIM_TYPE = {
  mediations: "complaint between buyer and seller",
  return: "product return",
  returns: "product return",
  fulfillment: "complaint handled with Mercado Livre (Full sale)",
  ml_case: "buyer cancelled because of a late delivery",
  cancel_sale: "seller cancelled the sale",
  cancel_purchase: "buyer cancelled the purchase",
  change: "product exchange",
  service: "service cancellation",
};

const CLAIM_STAGE = {
  claim: "buyer and seller are talking it out",
  dispute: "Mercado Livre is mediating",
  recontact: "reopened after it was closed",
  stale: "between buyer and Mercado Livre",
  none: null,
};

function reasonText(reasonId) {
  const id = String(reasonId || "");
  if (id.startsWith("PNR")) return "product not received";
  if (id.startsWith("PDD")) return "product different from the listing or defective";
  if (id.startsWith("CS")) return "purchase cancelled";
  return null;
}

const RETURN_STATUS = {
  pending: "return created, preparing the shipment",
  label_generated: "return label ready, waiting for the buyer to ship",
  scheduled: "pickup scheduled",
  shipped: "on the way back to the seller (money held)",
  pending_delivered: "arriving",
  delivered: "delivered to the seller",
  not_delivered: "return not delivered",
  return_to_buyer: "being sent back to the buyer",
  cancelled: "return cancelled",
  expired: "return expired",
  failed: "return could not be created",
};

const MONEY_STATUS = {
  retained: "held by Mercado Livre",
  refunded: "refunded to the buyer",
  available: "released to the seller",
};

/** Claims of a sale (pack when there is one, else order). */
async function claimsOfSale(sale) {
  const query = sale.packId ? { pack_id: sale.packId } : { order_id: sale.orders[0].id };
  const res = await mlApi("GET", `${BASE}/search`, { query: { ...query, limit: 10 } });
  return res?.data || [];
}

/** Open claims where the seller is the respondent. */
async function openClaimsOf(sellerId, limit = 10) {
  const res = await mlApi("GET", `${BASE}/search`, {
    query: {
      "players.role": "respondent",
      "players.user_id": sellerId,
      status: "opened",
      limit,
    },
  });
  return { claims: res?.data || [], total: Number(res?.paging?.total) || 0 };
}

async function getClaim(id) {
  return mlApi("GET", `${BASE}/${encodeURIComponent(id)}`);
}

function sellerActions(claim, sellerId) {
  const me = (claim.players || []).find(
    (p) => String(p.user_id) === String(sellerId) || p.type === "seller",
  );
  return (me?.available_actions || []).map((a) =>
    compact({ action: a.action, mandatory: a.mandatory || null, dueDate: a.due_date }),
  );
}

/** One line per claim, for lists. */
function claimBrief(claim) {
  return compact({
    id: String(claim.id),
    orderOrResource: claim.resource_id ? String(claim.resource_id) : null,
    type: claim.type,
    typeText: CLAIM_TYPE[claim.type] || claim.type,
    status: claim.status,
    stage: claim.stage,
    stageText: CLAIM_STAGE[claim.stage] ?? claim.stage,
    reason: reasonText(claim.reason_id),
    openedAt: claim.date_created,
    lastUpdated: claim.last_updated,
  });
}

/** A claim with its current situation, the seller's pending actions and any return. */
async function describeClaim(claim, sellerId) {
  const hasReturn =
    ["return", "returns"].includes(claim.type) ||
    (claim.related_entities || []).some((e) => String(e).includes("return"));
  const [detail, ret] = await Promise.all([
    mlGetOptional(`${BASE}/${encodeURIComponent(claim.id)}/detail`),
    hasReturn
      ? mlGetOptional(`/post-purchase/v2/claims/${encodeURIComponent(claim.id)}/returns`)
      : null,
  ]);
  const resolution = claim.resolution;
  return compact({
    ...claimBrief(claim),
    situation: detail
      ? compact({
          title: detail.title,
          description: detail.description,
          problem: detail.problem,
          waitingOn: detail.action_responsible,
          dueDate: detail.due_date,
        })
      : null,
    sellerActions: sellerActions(claim, sellerId),
    resolution: resolution
      ? compact({
          reason: resolution.reason,
          closedBy: resolution.closed_by,
          benefited: (resolution.benefited || []).join(", ") || null,
          at: resolution.date_created,
        })
      : null,
    return: ret
      ? compact({
          status: ret.status,
          statusText: RETURN_STATUS[ret.status] || ret.status,
          money: MONEY_STATUS[ret.status_money] || ret.status_money,
          refundWhen:
            ret.refund_at === "shipped"
              ? "when the buyer ships the return"
              : ret.refund_at === "delivered"
                ? "3 days after the seller receives it"
                : ret.refund_at,
          shipments: (ret.shipments || []).map((s) =>
            compact({
              status: s.status,
              trackingNumber: s.tracking_number,
              to: s.destination?.name,
            }),
          ),
        })
      : null,
  });
}

module.exports = { claimsOfSale, openClaimsOf, getClaim, describeClaim, claimBrief };
