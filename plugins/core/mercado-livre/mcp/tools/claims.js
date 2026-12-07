/**
 * Claims and returns (read only).
 *
 *   mercadolivre_get_claims   claims of a sale | one claim | the seller's open claims
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciar-reclamacoes
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciar-devolucoes
 */

const { z } = require("zod");
const { MlApiError } = require("../lib/client");
const { getSeller } = require("../lib/account");
const {
  resolveSale,
  assertBuyerAccess,
  isStaff,
  BUYER_NICKNAME_HINT,
  SALE_NUMBER_HINT,
} = require("../lib/sales");
const { claimsOfSale, openClaimsOf, getClaim, describeClaim, claimBrief } = require("../lib/claims");
const { ok, fail, toolError, numericId, READ } = require("../lib/format");

const MAX_DESCRIBED = 5;

const HANDS_OFF =
  "Hay.chat cannot act on claims: refunds, return labels, evidence and messages to the " +
  "mediator are done by the seller's team in Mercado Livre.";

function registerClaimTools(server) {
  server.registerTool(
    "mercadolivre_get_claims",
    {
      description:
        "Status of Mercado Livre claims (reclamações, mediations) and returns: for a sale, or " +
        "one claim by id. Says the type (product not received, different/defective, return, " +
        "cancellation), whether Mercado Livre is mediating, who must act next and by when, the " +
        "seller's pending actions, the resolution, and the return's shipment and money status. " +
        "With no sale or claim, the seller's team gets the list of open claims. Read only.",
      inputSchema: {
        order_id: z.string().optional().describe(SALE_NUMBER_HINT),
        claim_id: z.string().optional().describe("A claim id, if known."),
        buyer_nickname: z.string().optional().describe(BUYER_NICKNAME_HINT),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const seller = await getSeller();

        if (args.claim_id) {
          const id = numericId(args.claim_id);
          if (!id) throw toolError("BAD_INPUT", `"${args.claim_id}" is not a claim id.`);
          let claim;
          try {
            claim = await getClaim(id);
          } catch (err) {
            if (err instanceof MlApiError && [403, 404].includes(err.status)) {
              throw toolError("NOT_FOUND", `No claim ${id} on this seller's sales.`);
            }
            throw err;
          }
          if (!isStaff(extra)) {
            if (claim.resource !== "order" || !claim.resource_id) {
              throw toolError(
                "PRECONDITION",
                "Ask the buyer for the sale number and their nickname and look the claim up by sale.",
              );
            }
            const sale = await resolveSale(String(claim.resource_id));
            await assertBuyerAccess(extra, sale, args.buyer_nickname);
          }
          return ok({ claim: await describeClaim(claim, seller.id), note: HANDS_OFF });
        }

        if (args.order_id) {
          const sale = await resolveSale(args.order_id);
          await assertBuyerAccess(extra, sale, args.buyer_nickname);
          const claims = await claimsOfSale(sale);
          if (!claims.length) {
            return ok({
              saleNumber: sale.ref,
              claims: [],
              summary: `Sale ${sale.ref} has no claims or returns.`,
            });
          }
          const described = await Promise.all(
            claims.slice(0, MAX_DESCRIBED).map((c) => describeClaim(c, seller.id)),
          );
          return ok({ saleNumber: sale.ref, claims: described, note: HANDS_OFF });
        }

        if (!isStaff(extra)) {
          throw toolError(
            "PRECONDITION",
            "Ask the buyer for the sale number (Minhas compras) and their Mercado Livre nickname.",
          );
        }
        const { claims, total } = await openClaimsOf(seller.id);
        return ok({
          total,
          openClaims: claims.map(claimBrief),
          summary: total ? `${total} open claim(s).` : "No open claims.",
          note: HANDS_OFF,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerClaimTools };
