/**
 * Subscription lookup: "is my subscription active?", "when is the next charge?",
 * "which orders did my subscription create?".
 *
 *   appmax_find_subscriptions   GET /v1/subscriptions?email= | phone= | document= [&status=]
 *     @see https://docs.appmax.com.br/api-reference/subscriptions/listar-assinaturas
 *
 * customerData tool (see ../tool-risk.js): core runs it only for a verified
 * customer, and it searches only that customer's own email (or phone). Staff
 * may search any email, phone or CPF/CNPJ. Every hit is checked against the
 * caller before it is returned: a CPF/CNPJ narrows a search, it never proves
 * who the caller is. Each charge carries the Appmax order number it created,
 * which appmax_get_order opens; this is the only customer-to-orders link the
 * public API offers.
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, ownsRecord, digits } = require("@hay/plugin-sdk/identity");
const { appmaxApi } = require("../lib/client");
const { subscriptionIdentity, shapeSubscription } = require("../lib/orders");

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const STATUSES = ["ACTIVE", "PAUSED", "CANCELLED", "OVERDUE"];

function registerSubscriptionTools(server) {
  server.registerTool(
    "appmax_find_subscriptions",
    {
      description:
        "Find the verified customer's Appmax subscriptions: status (ACTIVE, PAUSED, CANCELLED, " +
        "OVERDUE, SUSPENDED, FINISHED), products, value in BRL, next charge date, card brand and " +
        "last 4 digits, and each charge with its date, status and the Appmax order number it " +
        "created (open it with appmax_get_order). Searches the verified customer's own email " +
        "or phone; staff may pass any email, phone or CPF/CNPJ. found=false when there is none.",
      inputSchema: {
        email: z.string().optional().describe("Customer's email (staff only: any email)."),
        phone: z.string().optional().describe("Customer's phone (staff only: any phone)."),
        document: z
          .string()
          .optional()
          .describe(
            "CPF or CNPJ to narrow the search. Results are still only the verified customer's own.",
          ),
        status: z
          .string()
          .optional()
          .describe("Only subscriptions in this status: ACTIVE, PAUSED, CANCELLED or OVERDUE."),
      },
    },
    async ({ email, phone, document, status }, extra) => {
      try {
        const identity = callerIdentity(extra);
        const doc = document ? digits(document) : "";
        if (document && doc.length !== 11 && doc.length !== 14) {
          throw toolError("BAD_INPUT", `"${document}" is not a CPF (11 digits) or CNPJ (14 digits).`);
        }
        const wantedStatus = status ? status.trim().toUpperCase() : undefined;
        if (wantedStatus && !STATUSES.includes(wantedStatus)) {
          throw toolError("BAD_INPUT", `status must be one of ${STATUSES.join(", ")}.`);
        }

        // Verified customer: their own email/phone (asking for anyone else's is refused).
        // Staff: whatever was asked. Nobody verified: refused.
        const own = lookupFor(identity, { email: email?.trim() || undefined, phone });
        const query = { status: wantedStatus, document: doc || undefined };
        if (own.email) query.email = own.email;
        else if (own.phone) query.phone = own.phone;
        if (!query.email && !query.phone && !query.document) {
          throw toolError("BAD_INPUT", "Provide the customer's email, phone or CPF/CNPJ.");
        }

        const res = await appmaxApi("GET", "/v1/subscriptions", { query });
        const all = res?.data?.subscriptions || [];
        const visible = all.filter((s) => ownsRecord(identity, subscriptionIdentity(s)));
        if (!visible.length) {
          return ok({
            found: false,
            message:
              "Appmax has no subscription for this customer" +
              (wantedStatus ? ` with status ${wantedStatus}` : "") +
              ". Ask whether they bought with another email, or hand off.",
          });
        }
        const pagination = res?.data?.pagination || {};
        return ok({
          found: true,
          subscriptions: visible.map(shapeSubscription),
          more:
            Number(pagination.last_page) > Number(pagination.current_page || 1)
              ? "Appmax has more subscriptions for this customer than shown (10 per page). " +
                "Narrow by status."
              : undefined,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerSubscriptionTools };
