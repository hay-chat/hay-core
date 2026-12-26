/**
 * Lookups a customer may run about themselves: their recent payments,
 * subscriptions and invoices.
 *
 * Stripe's hosted tools take a customer id or email from the AI and cannot be
 * told who is in the conversation, so core keeps them to the team. These run
 * in the plugin instead and take no customer identifier at all: the Stripe
 * customers are found by the email core verified for the conversation (see
 * `@hay/plugin-sdk/identity`), and only their records are returned.
 */
import { createRequire } from "node:module";
import type { McpServerInstance, ToolCallMeta, ToolRiskSpec } from "@hay/plugin-sdk";
import { iso, majorUnits, StripeApiError, type StripeClient } from "./disputes.js";

type Json = Record<string, any>;
type Identity = { trust: "verified" | "staff" | "none"; email?: string | null };

const require = createRequire(import.meta.url);
const { callerIdentity, verifiedEmail, sameEmail } = require("@hay/plugin-sdk/identity") as {
  callerIdentity(extra: { _meta?: ToolCallMeta } | undefined): Identity;
  verifiedEmail(identity: Identity, asked: string | undefined): string;
  sameEmail(a: unknown, b: unknown): boolean;
};
const { toolError, toolErrorResult, isToolError, codeForHttpStatus, codeForNetworkFailure } =
  require("@hay/plugin-sdk/tool-errors") as {
    toolError(code: string, message: string): Error;
    toolErrorResult(err: unknown): CallResult;
    isToolError(err: unknown): boolean;
    codeForHttpStatus(status: number, options: { idempotent: boolean }): string;
    codeForNetworkFailure(options: { idempotent: boolean }): string;
  };

interface CallResult {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;
/** Stripe customers with the same email whose records are merged into one answer. */
const MAX_CUSTOMERS = 10;

const NO_CUSTOMER_ARGUMENT =
  "It takes no customer id or email: it always answers for the verified customer in this " +
  "conversation, and cannot look up anyone else.";

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    limit: {
      type: "number",
      description: `How many to return, newest first (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
    },
  },
  required: [],
  additionalProperties: false,
};

interface Lookup {
  name: string;
  description: string;
  /** The key the records are returned under. */
  key: string;
  path: string;
  params: Array<[string, string]>;
  summarize(record: Json): Json;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

function summarizeCharge(charge: Json): Json {
  const card = charge.payment_method_details?.card;
  return {
    id: charge.id,
    paymentIntent: text(charge.payment_intent),
    amount: majorUnits(charge.amount, charge.currency),
    currency: charge.currency,
    status: charge.status,
    created: iso(charge.created),
    description: text(charge.description),
    refunded: charge.refunded === true,
    amountRefunded: majorUnits(charge.amount_refunded, charge.currency),
    card: card ? { brand: card.brand, last4: card.last4 } : undefined,
  };
}

function summarizeSubscription(subscription: Json): Json {
  const items: Json[] = subscription.items?.data ?? [];
  return {
    id: subscription.id,
    status: subscription.status,
    created: iso(subscription.created),
    currentPeriodEnd: iso(subscription.current_period_end ?? items[0]?.current_period_end),
    cancelAtPeriodEnd: subscription.cancel_at_period_end === true,
    canceledAt: iso(subscription.canceled_at),
    endedAt: iso(subscription.ended_at),
    trialEnd: iso(subscription.trial_end),
    items: items.map((item) => ({
      description: text(item.price?.nickname),
      amount: majorUnits(item.price?.unit_amount, item.price?.currency),
      currency: item.price?.currency,
      interval: item.price?.recurring?.interval,
      quantity: item.quantity,
    })),
  };
}

function summarizeInvoice(invoice: Json): Json {
  return {
    id: invoice.id,
    number: text(invoice.number),
    status: invoice.status,
    amountDue: majorUnits(invoice.amount_due, invoice.currency),
    amountPaid: majorUnits(invoice.amount_paid, invoice.currency),
    currency: invoice.currency,
    created: iso(invoice.created),
    dueDate: iso(invoice.due_date),
    description: text(invoice.description),
  };
}

const LOOKUPS: Lookup[] = [
  {
    name: "stripe_customer_payments",
    description:
      "The verified customer's own recent payments (charges) in Stripe: amount, currency, " +
      "status, date, description, refunded amount, card brand and last 4 digits. " +
      NO_CUSTOMER_ARGUMENT,
    key: "payments",
    path: "/v1/charges",
    params: [],
    summarize: summarizeCharge,
  },
  {
    name: "stripe_customer_subscriptions",
    description:
      "The verified customer's own subscriptions in Stripe, ended ones included: status, " +
      "price, billing interval, renewal date and whether it is set to cancel. " +
      NO_CUSTOMER_ARGUMENT,
    key: "subscriptions",
    path: "/v1/subscriptions",
    params: [["status", "all"]],
    summarize: summarizeSubscription,
  },
  {
    name: "stripe_customer_invoices",
    description:
      "The verified customer's own recent invoices in Stripe: number, status, amount due and " +
      "paid, currency, date, due date and description. " +
      NO_CUSTOMER_ARGUMENT,
    key: "invoices",
    path: "/v1/invoices",
    params: [],
    summarize: summarizeInvoice,
  },
];

export const CUSTOMER_LOOKUP_TOOLS = LOOKUPS.map(({ name, description }) => ({
  name,
  description,
  input_schema: INPUT_SCHEMA,
}));

const NAMES = LOOKUPS.map((lookup) => lookup.name);

/** Customer data: core runs these only for a verified customer and sends who that is. */
export const CUSTOMER_LOOKUP_TOOL_RISK: ToolRiskSpec = { read: NAMES, customerData: NAMES };

function pageSize(limit: unknown): number {
  const asked =
    typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_LIMIT;
  return Math.min(Math.max(asked, 1), MAX_LIMIT);
}

/**
 * The email to find the caller's Stripe customers by. Staff have no customer
 * of their own here; the hosted lookups are theirs to use.
 */
function callerEmail(meta: ToolCallMeta | undefined): string {
  const identity = callerIdentity({ _meta: meta });
  if (identity.trust === "staff") {
    throw toolError(
      "PRECONDITION",
      "This lookup answers for the verified customer in a conversation, and there is none in " +
        "the playground or a test run. Use Stripe's own lookups (for example list_invoices) here.",
    );
  }
  return verifiedEmail(identity, undefined);
}

/**
 * Ids of the Stripe customers with exactly this email. Stripe matches the
 * email case-sensitively, so its lower-case form is tried too.
 */
async function customerIds(client: StripeClient, email: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const candidate of new Set([email, email.toLowerCase()])) {
    const page = await client.request("GET", "/v1/customers", [
      ["email", candidate],
      ["limit", String(MAX_CUSTOMERS)],
    ]);
    for (const customer of (page.data ?? []) as Json[]) {
      // Checked again here, so the answer never depends on Stripe's filter alone.
      if (
        customer.deleted !== true &&
        typeof customer.id === "string" &&
        sameEmail(customer.email, email)
      ) {
        ids.add(customer.id);
      }
    }
  }
  return [...ids].slice(0, MAX_CUSTOMERS);
}

async function run(
  client: StripeClient,
  lookup: Lookup,
  limit: number,
  email: string,
): Promise<Json> {
  const ids = await customerIds(client, email);
  if (ids.length === 0) {
    return {
      [lookup.key]: [],
      note: "No Stripe customer has this customer's verified email, so there is nothing to show.",
    };
  }
  const records: Json[] = [];
  for (const id of ids) {
    const page = await client.request("GET", lookup.path, [
      ["customer", id],
      ["limit", String(limit)],
      ...lookup.params,
    ]);
    // A record is kept only when Stripe says it belongs to the customer asked for.
    records.push(
      ...((page.data ?? []) as Json[]).filter(
        (record) => (record.customer?.id ?? record.customer) === id,
      ),
    );
  }
  records.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
  return { [lookup.key]: records.slice(0, limit).map(lookup.summarize) };
}

/** The in-process MCP server with the plugin's own customer lookups. */
export function createCustomerLookupServer(
  client: StripeClient,
): Required<Pick<McpServerInstance, "listTools" | "callTool">> {
  return {
    async listTools() {
      return CUSTOMER_LOOKUP_TOOLS;
    },
    async callTool(name, args, meta): Promise<CallResult> {
      try {
        const lookup = LOOKUPS.find((candidate) => candidate.name === name);
        if (!lookup) throw toolError("BAD_INPUT", `Unknown tool: ${name}`);
        const email = callerEmail(meta);
        const result = await run(client, lookup, pageSize(args?.limit), email);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        if (isToolError(error)) return toolErrorResult(error);
        // Stripe's error text can repeat what was asked for; it is not passed on.
        const code =
          error instanceof StripeApiError
            ? codeForHttpStatus(error.status, { idempotent: true })
            : codeForNetworkFailure({ idempotent: true });
        return toolErrorResult(toolError(code, "Stripe could not complete this lookup."));
      }
    },
  };
}
