/**
 * Freight quote: request building from what the agent passed, and the
 * agent-facing shape of Loggi's answer.
 *
 * POST /v1/companies/{company_id}/quotations (https://docs.api.loggi.com/reference/quote)
 *   body { shipFrom: { correios: { logradouro, numero?, cep, cidade, uf } },
 *          shipTo:   { correios: { … } },
 *          packages: [ { weightG (≤ 30000), lengthCm, widthCm, heightCm (≤ 100, integers),
 *                        goodsValue: { currencyCode, units, nanos } } ] }
 *   → { packagesQuotations: [ { quotations: [ { price: { totalAmount, baseAmount, taxesAndFees },
 *        sloInDays, freightType, freightTypeLabel, pickupType, externalServiceId } ] } ] }
 *
 * The `correios` address needs a street, CEP, city and two-letter UF: Loggi
 * prices from the address, not from the CEP alone. The ship-from address is
 * the store's, from the plugin settings.
 *
 * The price is `totalAmount`: what Loggi charges the store for this parcel,
 * taxes and fees included. The base amount and the tax breakdown are left out.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  compact,
  clean,
  normalizeCep,
  cepText,
  parseNumber,
  fromMoney,
  toMoney,
  formatBrl,
  normalizeUf,
} = require("./format");

const MAX_WEIGHT_G = 30000;
const MAX_SIDE_CM = 100;

function measure(value, field, unit, max) {
  const n = parseNumber(value);
  if (n === null || n <= 0) {
    throw toolError(
      "BAD_INPUT",
      `${field} must be a number above zero (${unit}). Use the packaged size and weight from ` +
        "the product catalogue.",
      { details: { field, received: value ?? null } },
    );
  }
  if (n > max) {
    throw toolError(
      "PRECONDITION",
      `${field} is above Loggi's limit (${max} ${unit}). Loggi cannot carry this parcel; the ` +
        "store team must arrange shipping (hand off).",
      { details: { field, received: n, limit: max } },
    );
  }
  return n;
}

function text(value, field, max, what) {
  const t = clean(typeof value === "number" ? String(value) : value);
  if (!t) {
    throw toolError("BAD_INPUT", `${what} is needed for a Loggi quote. Ask the customer for it.`, {
      details: { field },
    });
  }
  return t.slice(0, max);
}

function uf(value, field) {
  const code = normalizeUf(value);
  if (!code) {
    throw toolError(
      "BAD_INPUT",
      `"${String(value ?? "").slice(0, 30)}" is not a Brazilian state. Use the two-letter UF, ` +
        "e.g. SP.",
      { details: { field } },
    );
  }
  return code;
}

/** The store's ship-from address from the MCP env, or PRECONDITION when incomplete. */
function originAddress(env = process.env) {
  const values = {
    cep: clean(env.LOGGI_ORIGIN_CEP),
    street: clean(env.LOGGI_ORIGIN_STREET),
    city: clean(env.LOGGI_ORIGIN_CITY),
    state: clean(env.LOGGI_ORIGIN_STATE),
  };
  if (!values.cep || !values.street || !values.city || !normalizeUf(values.state)) {
    throw toolError(
      "PRECONDITION",
      "The store's ship-from address is not complete in the Loggi plugin settings (CEP, " +
        "street, city and state), so no quote can be made. The store team needs to fill it in.",
      { details: { field: "origin" } },
    );
  }
  return {
    logradouro: values.street.slice(0, 128),
    cep: normalizeCep(values.cep, "origin_cep"),
    cidade: values.city.slice(0, 32),
    uf: normalizeUf(values.state),
  };
}

/**
 * @param {{ destination_cep: string, destination_street: string, destination_number?: string,
 *           destination_city: string, destination_state: string, weight_kg: number|string,
 *           length_cm: number|string, width_cm: number|string, height_cm: number|string,
 *           goods_value: number|string }} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function buildQuoteRequest(args, env = process.env) {
  const shipFrom = originAddress(env);
  const shipTo = compact({
    logradouro: text(args.destination_street, "destination_street", 128, "The street"),
    numero: clean(args.destination_number)?.slice(0, 8),
    cep: normalizeCep(args.destination_cep, "destination_cep"),
    cidade: text(args.destination_city, "destination_city", 32, "The city"),
    uf: uf(args.destination_state, "destination_state"),
  });
  const weightKg = measure(args.weight_kg, "weight_kg", "kg", MAX_WEIGHT_G / 1000);
  const value = parseNumber(args.goods_value);
  if (value === null || value < 0) {
    throw toolError(
      "BAD_INPUT",
      "goods_value must be the value of the items in the parcel in BRL, e.g. 129.90.",
      { details: { field: "goods_value", received: args.goods_value ?? null } },
    );
  }
  return {
    shipFrom: { correios: shipFrom },
    shipTo: { correios: shipTo },
    packages: [
      {
        weightG: Math.ceil(weightKg * 1000),
        lengthCm: Math.ceil(measure(args.length_cm, "length_cm", "cm", MAX_SIDE_CM)),
        widthCm: Math.ceil(measure(args.width_cm, "width_cm", "cm", MAX_SIDE_CM)),
        heightCm: Math.ceil(measure(args.height_cm, "height_cm", "cm", MAX_SIDE_CM)),
        goodsValue: toMoney(value),
      },
    ],
  };
}

/** Loggi answer → options sorted by price. */
function shapeQuote(raw, request) {
  // The schema documents an object, the examples an array: read both.
  const perPackage = Array.isArray(raw?.packagesQuotations)
    ? raw.packagesQuotations[0]
    : raw?.packagesQuotations;
  const list = Array.isArray(perPackage?.quotations) ? perPackage.quotations : [];
  const options = [];
  for (const q of list) {
    const price = fromMoney(q?.price?.totalAmount);
    if (price === null) continue;
    const days = Number(q?.sloInDays);
    options.push(
      compact({
        service: clean(q?.freightTypeLabel) || clean(q?.freightType),
        freightType: clean(q?.freightType),
        pickupType: clean(q?.pickupType),
        price: { amount: price, currency: clean(q?.price?.totalAmount?.currencyCode) || "BRL" },
        priceText: formatBrl(price),
        deliveryDays: Number.isFinite(days) && days >= 0 ? Math.round(days) : null,
      }),
    );
  }

  const from = request.shipFrom.correios;
  const to = request.shipTo.correios;
  const route = `${cepText(from.cep)} → ${cepText(to.cep)}`;
  if (!options.length) {
    throw toolError(
      "NOT_FOUND",
      `Loggi has no service for ${route} with this parcel. Check the destination CEP with the ` +
        "customer; if it is right, Loggi does not deliver there for this store and the store " +
        "team must arrange shipping (hand off).",
      { details: { origin: cepText(from.cep), destination: cepText(to.cep) } },
    );
  }

  options.sort(
    (a, b) => a.price.amount - b.price.amount || (a.deliveryDays ?? 999) - (b.deliveryDays ?? 999),
  );
  const describe = (o) =>
    `${o.service || "Loggi"} ${o.priceText}` +
    `${o.deliveryDays !== undefined ? `, ${o.deliveryDays} day${o.deliveryDays === 1 ? "" : "s"}` : ""}`;
  const cheapest = options[0];
  const fastest = options
    .filter((o) => o.deliveryDays !== undefined)
    .reduce((best, o) => (!best || o.deliveryDays < best.deliveryDays ? o : best), null);
  let summary =
    `${options.length} Loggi option${options.length === 1 ? "" : "s"} for ${route} ` +
    `(${to.cidade}/${to.uf}). Cheapest: ${describe(cheapest)}.`;
  if (fastest && fastest !== cheapest) summary += ` Fastest: ${describe(fastest)}.`;

  return {
    origin: cepText(from.cep),
    destination: `${cepText(to.cep)} ${to.cidade}/${to.uf}`,
    options,
    summary,
    next:
      "Prices are Loggi's charge to the store for this parcel, taxes included; the store's " +
      "checkout may show a different shipping price. Delivery days are Loggi's estimate after " +
      "pickup. This is a quote, not a booking.",
  };
}

module.exports = { buildQuoteRequest, shapeQuote, originAddress, MAX_WEIGHT_G, MAX_SIDE_CM };
