/**
 * Freight quote: request building and the agent-facing answer.
 *
 * POST /quote_by_product (docs.intelipost.com.br, tms-embarcador
 * reference/openapi.json, "Criar cotação por produto"): the quote Intelipost
 * recommends, because the merchant's freight rules can use the SKU. Each product
 * is ONE unit (weight kg, dimensions cm, unit price) with a quantity. The answer
 * lists `delivery_options` with `final_shipping_cost` (what the customer pays,
 * after the store's rules) and `delivery_estimate_business_days`.
 *
 * The quote id is not returned: it is a 64-bit number JSON parsing would round.
 *
 * Not sent: `identification` (session, IP, URL) and `tax_id` (the customer's
 * CPF/CNPJ); the quote does not need them.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  compact,
  clean,
  normalizeCep,
  formatCep,
  parseNumber,
  brl,
  formatBrl,
  dateOnly,
} = require("./format");

const MAX_OPTIONS = 10;

function positive(value, field) {
  const n = parseNumber(value);
  if (n === null || n <= 0) {
    throw toolError(
      "BAD_INPUT",
      `${field} must be a number above zero. Use the product's packaged weight (kg) and ` +
        "dimensions (cm) from the catalogue.",
      { details: { field } },
    );
  }
  return n;
}

/**
 * @param {object} args - the tool arguments
 * @param {string|undefined} defaultOrigin - the store's origin CEP from the settings
 */
function buildQuoteRequest(args, defaultOrigin) {
  const destination = normalizeCep(args.destination_cep, "destination_cep");
  const originInput = clean(args.origin_cep) || clean(defaultOrigin);
  if (!originInput) {
    throw toolError(
      "PRECONDITION",
      "No ship-from CEP is set. The store team sets Origin CEP in the Intelipost plugin " +
        "settings; until then pass origin_cep.",
    );
  }
  const origin = normalizeCep(originInput, "origin_cep");
  const items = Array.isArray(args.items) ? args.items : [];
  if (!items.length) {
    throw toolError("BAD_INPUT", "Give at least one item to quote.", {
      details: { field: "items" },
    });
  }
  const products = items.map((item, i) => {
    const quantity = item.quantity === undefined ? 1 : Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw toolError("BAD_INPUT", `items[${i}].quantity must be a whole number from 1.`, {
        details: { field: `items[${i}].quantity` },
      });
    }
    const price = parseNumber(item.unit_price);
    if (price === null || price < 0) {
      throw toolError(
        "BAD_INPUT",
        `items[${i}].unit_price must be the price of one unit in BRL, e.g. 89.90.`,
        { details: { field: `items[${i}].unit_price` } },
      );
    }
    return compact({
      weight: positive(item.weight_kg, `items[${i}].weight_kg`),
      length: positive(item.length_cm, `items[${i}].length_cm`),
      height: positive(item.height_cm, `items[${i}].height_cm`),
      width: positive(item.width_cm, `items[${i}].width_cm`),
      cost_of_goods: price,
      quantity,
      sku_id: clean(item.sku),
    });
  });
  return { origin_zip_code: origin, destination_zip_code: destination, products };
}

function mapOption(option) {
  const price = parseNumber(option?.final_shipping_cost);
  return compact({
    deliveryMethodId: option?.delivery_method_id ?? null,
    service: clean(option?.description) || clean(option?.delivery_method_name),
    carrier: clean(option?.logistic_provider_name),
    type: clean(option?.delivery_method_type),
    price: price === null ? null : brl(price),
    free: price === 0 ? true : null,
    businessDays: Number.isFinite(option?.delivery_estimate_business_days)
      ? option.delivery_estimate_business_days
      : null,
    estimatedDate: dateOnly(option?.delivery_estimate_date_exact_iso),
    schedulingAvailable: option?.scheduling_enabled === true ? true : null,
    pickupPoint: option?.pickup_enabled === true ? true : null,
  });
}

/** Options hidden from the store's checkout are not offered here either. */
function offered(option) {
  return (
    option &&
    option.shown_to_client !== false &&
    option.removed_by_return_modes !== true &&
    option.removed_by_quote_id_rules !== true
  );
}

function shapeQuote(content, request) {
  const options = (Array.isArray(content?.delivery_options) ? content.delivery_options : [])
    .filter(offered)
    .map(mapOption)
    .filter((o) => o.price)
    .sort(
      (a, b) => a.price.amount - b.price.amount || (a.businessDays ?? 99) - (b.businessDays ?? 99),
    );
  const destination = formatCep(request.destination_zip_code);
  if (!options.length) {
    throw toolError(
      "NOT_FOUND",
      `No delivery option is available to CEP ${destination} for these items. The CEP may be ` +
        "outside the carriers' coverage or the parcel too heavy or large. Tell the customer, " +
        "and hand off to the team if they still want to order.",
      { details: { destination } },
    );
  }
  const cheapest = options[0];
  const fastest = options
    .filter((o) => o.businessDays !== undefined)
    .reduce((best, o) => (best && best.businessDays <= o.businessDays ? best : o), null);
  const describe = (o) =>
    `${o.service || o.carrier}${o.carrier && o.service ? ` (${o.carrier})` : ""} ` +
    `${o.free ? "free" : formatBrl(o.price.amount)}` +
    (o.businessDays !== undefined ? `, ${o.businessDays} business days` : "");
  return {
    origin: formatCep(request.origin_zip_code),
    destination,
    options: options.slice(0, MAX_OPTIONS),
    ...(options.length > MAX_OPTIONS ? { moreOptions: options.length - MAX_OPTIONS } : {}),
    summary:
      `${options.length} option${options.length === 1 ? "" : "s"} to CEP ${destination}. ` +
      `Cheapest: ${describe(cheapest)}.` +
      (fastest && fastest !== cheapest ? ` Fastest: ${describe(fastest)}.` : "") +
      " Delivery time counts business days; prices include the store's shipping rules.",
  };
}

module.exports = { buildQuoteRequest, shapeQuote };
