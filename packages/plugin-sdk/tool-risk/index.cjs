/**
 * Tool risk classification for plugin MCP tools.
 *
 * Every tool a plugin registers should say whether it only reads, and if it
 * writes, what kind of write it is. Hay.chat core reads this from the cached
 * tools/list result to decide whether a call may run straight away, must be
 * simulated (playground dry-run) or must wait for a human's approval.
 *
 * The result rides on standard MCP fields:
 *   annotations.readOnlyHint / annotations.destructiveHint
 *   _meta["chat.hay/category"]  (write tools only)
 *
 * A money tool that enforces a merchant-set cap itself (e.g. a goodwill coupon
 * capped at 10%) can say so with `capped: [name]` in the spec. That sets
 * _meta["chat.hay/capEnforced"] = true, and core lets calls within the cap run
 * without approval. Above the cap the tool must refuse with the NEEDS_APPROVAL
 * tool error; core then holds the call for a person, and an approved retry
 * reaches the tool with the `approvalArg` argument filled in by core.
 *
 * A read tool that returns a customer's personal data (a profile, an order
 * history) says so with `customerData: [name]`. That sets
 * _meta["chat.hay/customerData"] = true: core runs it only for a verified
 * customer and passes that identity with the call (see ../identity); the tool
 * returns only that customer's records.
 *
 * A tool the plugin does not classify gets no annotations, and core treats it
 * as an unknown write (the safe default).
 *
 * Plain CommonJS with no dependencies, like ../tool-errors: local MCP servers
 * are CommonJS scripts spawned with `node`.
 */

const CATEGORY_META_KEY = "chat.hay/category";
const CAP_ENFORCED_META_KEY = "chat.hay/capEnforced";
const CUSTOMER_DATA_META_KEY = "chat.hay/customerData";
/** Marks a tool served by a hosted third-party server (see withExternalToolRisk). */
const EXTERNAL_META_KEY = "chat.hay/external";
/**
 * Argument a capped tool declares (optional string) to learn that a person
 * approved this exact call. Core always overwrites it: empty on normal calls,
 * the pending action id on an approved retry. The model can never set it.
 */
const APPROVAL_ARG = "hay_approval_id";

/** Write categories core understands. Anything else reads as "other_write". */
const WRITE_CATEGORIES = Object.freeze({
  refund: { destructive: true },
  cancel: { destructive: true },
  discount: { destructive: true },
  // Swapping or exchanging items ships goods or changes what the shopper paid for.
  exchange: { destructive: true },
  return: { destructive: false },
  address_change: { destructive: true },
  customer_update: { destructive: true },
  note: { destructive: false },
  // Deletes data, changes how the account is set up (helpdesk triggers), or
  // cannot be taken back (a cancelled booking, submitted dispute evidence).
  // Core always holds it for approval while approval is on.
  destructive: { destructive: true },
  other_write: { destructive: true },
});

/** @param {unknown} category */
function isWriteCategory(category) {
  return (
    typeof category === "string" && Object.prototype.hasOwnProperty.call(WRITE_CATEGORIES, category)
  );
}

/**
 * The MCP annotations + _meta for one tool, or null when the spec does not
 * mention it.
 *
 * @param {string} name
 * @param {{ read?: string[], write?: Record<string, string>, capped?: string[], customerData?: string[] }} spec
 */
function riskFor(name, spec) {
  if ((spec.read || []).includes(name)) {
    const risk = { annotations: { readOnlyHint: true, destructiveHint: false } };
    if ((spec.customerData || []).includes(name)) risk._meta = { [CUSTOMER_DATA_META_KEY]: true };
    return risk;
  }
  const write = spec.write || {};
  const category = Object.prototype.hasOwnProperty.call(write, name) ? write[name] : undefined;
  if (!category) return null;
  if (!isWriteCategory(category)) {
    throw new Error(`Unknown tool category "${category}" for ${name}`);
  }
  const _meta = { [CATEGORY_META_KEY]: category };
  if ((spec.capped || []).includes(name)) _meta[CAP_ENFORCED_META_KEY] = true;
  return {
    annotations: { readOnlyHint: false, destructiveHint: WRITE_CATEGORIES[category].destructive },
    _meta,
  };
}

/**
 * Check a risk spec once, where the plugin declares it, so a typo fails loudly
 * at startup instead of leaving a tool unclassified. `read`, `write`,
 * `capped` and `customerData` are all optional. Returns the spec with all
 * four present.
 *
 * @param {{ read?: string[], write?: Record<string, string>, capped?: string[], customerData?: string[] } | undefined} spec
 * @returns {{ read: string[], write: Record<string, string>, capped: string[], customerData: string[] }}
 */
function normalizeToolRiskSpec(spec) {
  if (spec === undefined || spec === null) {
    return { read: [], write: {}, capped: [], customerData: [] };
  }
  if (typeof spec !== "object") throw new Error("toolRisk must be an object");
  const read = spec.read ?? [];
  const write = spec.write ?? {};
  const capped = spec.capped ?? [];
  const customerData = spec.customerData ?? [];
  if (!Array.isArray(read) || read.some((name) => typeof name !== "string")) {
    throw new Error("toolRisk.read must be an array of tool names");
  }
  if (typeof write !== "object" || Array.isArray(write)) {
    throw new Error("toolRisk.write must map tool names to a category");
  }
  for (const [name, category] of Object.entries(write)) {
    if (!isWriteCategory(category)) {
      throw new Error(`Unknown tool category "${category}" for ${name}`);
    }
    if (read.includes(name)) {
      throw new Error(`Tool ${name} is declared both read and write`);
    }
  }
  if (!Array.isArray(capped) || capped.some((name) => typeof name !== "string")) {
    throw new Error("toolRisk.capped must be an array of tool names");
  }
  for (const name of capped) {
    // Only a write can enforce its own cap; a capped read or unknown tool is a typo.
    if (!Object.prototype.hasOwnProperty.call(write, name)) {
      throw new Error(`Capped tool ${name} must also be declared in toolRisk.write`);
    }
  }
  if (!Array.isArray(customerData) || customerData.some((name) => typeof name !== "string")) {
    throw new Error("toolRisk.customerData must be an array of tool names");
  }
  for (const name of customerData) {
    if (!read.includes(name)) {
      throw new Error(`Customer-data tool ${name} must also be declared in toolRisk.read`);
    }
  }
  return { read, write, capped, customerData };
}

/**
 * Merge a plugin's declared risk into tool descriptors from tools/list. Used
 * for in-process servers, whose tools/list the plugin cannot edit. A declared
 * tool takes the declaration, which wins over whatever the server says. Any
 * other tool is left as the server sent it.
 *
 * @template {{ name: string, annotations?: object, _meta?: object }} T
 * @param {T[]} tools
 * @param {{ read?: string[], write?: Record<string, string>, capped?: string[], customerData?: string[] } | undefined} spec
 * @returns {T[]}
 */
function withToolRisk(tools, spec) {
  const normalized = normalizeToolRiskSpec(spec);
  return tools.map((tool) => {
    const risk = tool && typeof tool.name === "string" ? riskFor(tool.name, normalized) : null;
    if (!risk) return tool;
    const merged = { ...tool, annotations: { ...(tool.annotations || {}), ...risk.annotations } };
    if (risk._meta) merged._meta = { ...(tool._meta || {}), ...risk._meta };
    return merged;
  });
}

/**
 * withToolRisk for a hosted third-party server, whose own risk hints never
 * count: only the plugin's declaration says a tool is a read or names its write
 * category, so any other tool is an unclassified write (held). Every tool is
 * marked external, because the server is never told who the customer is.
 *
 * @template {{ name: string, annotations?: object, _meta?: object }} T
 * @param {T[]} tools
 * @param {{ read?: string[], write?: Record<string, string>, capped?: string[], customerData?: string[] } | undefined} spec
 * @returns {T[]}
 */
function withExternalToolRisk(tools, spec) {
  const unhinted = tools.map((tool) => {
    const {
      readOnlyHint: _readOnly,
      destructiveHint: _destructive,
      ...annotations
    } = tool.annotations || {};
    const _meta = Object.fromEntries(
      Object.entries(tool._meta || {}).filter(([key]) => !key.startsWith("chat.hay/")),
    );
    return { ...tool, annotations, _meta };
  });
  return withToolRisk(unhinted, spec).map((tool) => ({
    ...tool,
    _meta: { ...tool._meta, [EXTERNAL_META_KEY]: true },
  }));
}

/**
 * Make every later `server.tool(...)` or `server.registerTool(...)` registration
 * carry its risk class. Mutates and returns the server. For `tool()`, fakes that
 * return nothing (test harnesses) are left alone; for `registerTool()` the risk
 * is merged into the config, over any annotations the tool set itself.
 *
 * @template T
 * @param {T} server an McpServer
 * @param {{ read?: string[], write?: Record<string, string>, capped?: string[], customerData?: string[] }} spec
 * @returns {T}
 */
function applyToolRisk(server, spec) {
  if (typeof server.tool === "function") {
    const register = server.tool.bind(server);
    server.tool = (...args) => {
      const registered = register(...args);
      const risk = riskFor(args[0], spec);
      if (risk && registered && typeof registered.update === "function") {
        registered.update(risk);
      }
      return registered;
    };
  }
  if (typeof server.registerTool === "function") {
    const registerTool = server.registerTool.bind(server);
    server.registerTool = (name, config, handler) => {
      const risk = riskFor(name, spec);
      if (!risk) return registerTool(name, config, handler);
      return registerTool(
        name,
        {
          ...config,
          annotations: { ...(config && config.annotations), ...risk.annotations },
          _meta: { ...(config && config._meta), ...risk._meta },
        },
        handler,
      );
    };
  }
  return server;
}

module.exports = {
  CATEGORY_META_KEY,
  CAP_ENFORCED_META_KEY,
  CUSTOMER_DATA_META_KEY,
  EXTERNAL_META_KEY,
  APPROVAL_ARG,
  WRITE_CATEGORIES,
  riskFor,
  applyToolRisk,
  normalizeToolRiskSpec,
  withToolRisk,
  withExternalToolRisk,
};
