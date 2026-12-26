/**
 * Tool risk classification (D7-2 / D4-2).
 *
 * Plugins describe each MCP tool with standard annotations plus a Hay.chat
 * write category in `_meta["chat.hay/category"]` (see @hay/plugin-sdk/tool-risk).
 * Core never knows plugin ids: it only reads those fields. A tool that does not
 * say it is read-only is treated as a write, so an unclassified tool is held
 * or simulated rather than run blind.
 */

export const TOOL_CATEGORY_META_KEY = "chat.hay/category";

/**
 * A write tool that enforces a merchant-set cap itself (e.g. a goodwill coupon).
 * Within the cap it runs without approval; above it, the plugin refuses with a
 * NEEDS_APPROVAL tool error and core holds the call for a person (D16-6).
 */
export const TOOL_CAP_ENFORCED_META_KEY = "chat.hay/capEnforced";

/**
 * A read tool that returns a customer's personal data (profile, order history).
 * Core runs it only when the conversation has a verified customer identity
 * (see customer-identity.ts) and passes that identity to the plugin, which
 * returns only that customer's records.
 */
export const TOOL_CUSTOMER_DATA_META_KEY = "chat.hay/customerData";

/**
 * A tool served by a hosted third-party MCP server. That server is never told
 * who the customer is, so it cannot limit records to them: its customer-data
 * reads run only for the org's own staff.
 */
export const TOOL_EXTERNAL_META_KEY = "chat.hay/external";

/**
 * The argument core fills with the pending action's id when it re-runs an
 * approved over-cap call. Core always overwrites it, so the model cannot set it.
 */
export const TOOL_APPROVAL_ARG = "hay_approval_id";

export const WRITE_CATEGORIES = [
  "refund",
  "cancel",
  "discount",
  "exchange",
  "return",
  "address_change",
  "customer_update",
  "note",
  "destructive",
  "other_write",
] as const;

export type WriteCategory = (typeof WRITE_CATEGORIES)[number];

/**
 * Deletes data, changes account configuration or cannot be taken back (e.g.
 * submitted dispute evidence). Always held while approval is
 * on, like an unclassified write; the owner cannot switch it off per category.
 */
export const DESTRUCTIVE_CATEGORY: WriteCategory = "destructive";

/** Writes that move money or undo a sale (an exchange ships goods or changes what was paid for). */
export const MONEY_CATEGORIES: ReadonlySet<WriteCategory> = new Set([
  "refund",
  "cancel",
  "discount",
  "exchange",
]);

export type ToolRisk =
  | {
      readOnly: true;
      category: null;
      classified: true;
      capEnforced?: undefined;
      customerData?: true;
      external?: true;
    }
  | {
      readOnly: false;
      category: WriteCategory;
      classified: boolean;
      capEnforced?: true;
      customerData?: undefined;
      external?: true;
    };

export interface ToolRiskSource {
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
  _meta?: Record<string, unknown> | null;
}

/**
 * Classify a tool from its cached MCP descriptor.
 *  - readOnlyHint === true -> read (plus customerData when declared)
 *  - a known category -> that write category (plus capEnforced when declared)
 *  - anything else -> unclassified write ("other_write", classified: false)
 */
export function classifyTool(tool: ToolRiskSource | null | undefined): ToolRisk {
  const risk = classifyRisk(tool);
  if (tool?._meta?.[TOOL_EXTERNAL_META_KEY] === true) risk.external = true;
  return risk;
}

function classifyRisk(tool: ToolRiskSource | null | undefined): ToolRisk {
  if (tool?.annotations?.readOnlyHint === true) {
    const risk: ToolRisk = { readOnly: true, category: null, classified: true };
    if (tool._meta?.[TOOL_CUSTOMER_DATA_META_KEY] === true) risk.customerData = true;
    return risk;
  }
  const raw = tool?._meta?.[TOOL_CATEGORY_META_KEY];
  if (typeof raw === "string" && (WRITE_CATEGORIES as readonly string[]).includes(raw)) {
    const risk: ToolRisk = { readOnly: false, category: raw as WriteCategory, classified: true };
    if (tool?._meta?.[TOOL_CAP_ENFORCED_META_KEY] === true) risk.capEnforced = true;
    return risk;
  }
  return { readOnly: false, category: "other_write", classified: false };
}

export const READ_RISK: ToolRisk = { readOnly: true, category: null, classified: true };

/**
 * A core tool with a side effect inside Hay.chat itself (a message to this
 * shopper, a ticket or case for the team). Simulated in a dry-run
 * conversation; never touches the merchant's store, so it skips the shopper
 * confirmation and the approval gate (see ToolExecutionService.runStep).
 */
export const CORE_WRITE_RISK: ToolRisk = { readOnly: false, category: "note", classified: true };
