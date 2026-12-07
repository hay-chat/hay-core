/**
 * Freight quote: request building from what the agent passed, and the
 * agent-facing shape of Frenet's answer.
 *
 * POST /shipping/quote (https://docs.frenet.com.br/reference/calculateshippingquote)
 *   body { SellerCEP, RecipientCEP, ShipmentInvoiceValue, ShippingServiceCode?,
 *          RecipientCountry?, ShippingItemArray: [ { Weight (kg), Length, Height,
 *          Width (cm), Quantity, SKU?, isFragile? } ] }
 *   → { ShippingSevicesArray: [ { Carrier, CarrierCode, ServiceCode,
 *        ServiceDescription, ShippingPrice, DeliveryTime, Error, Msg,
 *        OriginalShippingPrice, OriginalDeliveryTime } ], Timeout }
 *
 * The prices are the ones the store's Frenet rules produce (free shipping,
 * markups): what the customer pays at checkout. Original* values are the
 * carrier's before those rules, store-internal, and are left out.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { compact, normalizeCep, parseNumber, brl, formatBrl } = require("./format");

const MAX_ITEMS = 50;
const MAX_OPTIONS = 15;

function positive(value, field, index, unit) {
  const n = parseNumber(value);
  if (n === null || n <= 0) {
    throw toolError(
      "BAD_INPUT",
      `Item ${index + 1}: ${field} must be a number above zero (${unit}). Use the product's ` +
        "packaged weight and dimensions from the catalogue.",
      { details: { field: `items[${index}].${field}`, received: value ?? null } },
    );
  }
  return n;
}

/** Agent items → Frenet ShippingItemArray. */
function buildItems(items) {
  if (!Array.isArray(items) || !items.length) {
    throw toolError(
      "BAD_INPUT",
      "Give at least one item with its weight (kg) and dimensions (cm). Look them up in the " +
        "product catalogue; Frenet cannot quote without them.",
      { details: { field: "items" } },
    );
  }
  if (items.length > MAX_ITEMS) {
    throw toolError("BAD_INPUT", `At most ${MAX_ITEMS} items per quote.`, {
      details: { field: "items" },
    });
  }
  return items.map((item, i) => {
    const quantity = item.quantity === undefined ? 1 : parseNumber(item.quantity);
    if (quantity === null || quantity < 1 || !Number.isInteger(quantity)) {
      throw toolError("BAD_INPUT", `Item ${i + 1}: quantity must be a whole number from 1.`, {
        details: { field: `items[${i}].quantity` },
      });
    }
    return compact({
      Weight: positive(item.weight_kg, "weight_kg", i, "kg, e.g. 0.5"),
      Length: positive(item.length_cm, "length_cm", i, "cm"),
      Height: positive(item.height_cm, "height_cm", i, "cm"),
      Width: positive(item.width_cm, "width_cm", i, "cm"),
      Quantity: quantity,
      SKU: typeof item.sku === "string" ? item.sku.trim() : null,
    });
  });
}

/**
 * @param {{ destination_cep: string, origin_cep?: string, order_value: number|string,
 *           items: object[], service_code?: string }} args
 * @param {string} [defaultOriginCep] - the store's CEP from the plugin settings
 */
function buildQuoteRequest(args, defaultOriginCep) {
  const recipient = normalizeCep(args.destination_cep, "destination_cep");
  const originInput = String(args.origin_cep ?? "").trim() || String(defaultOriginCep ?? "").trim();
  if (!originInput) {
    throw toolError(
      "PRECONDITION",
      "The store's origin CEP is not set in the Frenet plugin settings, so no quote can be " +
        "made. The store team needs to fill in Origin CEP.",
      { details: { field: "origin_cep" } },
    );
  }
  const seller = normalizeCep(originInput, "origin_cep");
  const value = parseNumber(args.order_value);
  if (value === null || value < 0) {
    throw toolError(
      "BAD_INPUT",
      "order_value must be the total value of the items in BRL, e.g. 129.90.",
      { details: { field: "order_value", received: args.order_value ?? null } },
    );
  }
  const body = {
    SellerCEP: seller,
    RecipientCEP: recipient,
    ShipmentInvoiceValue: Math.round(value * 100) / 100,
    ShippingItemArray: buildItems(args.items),
    RecipientCountry: "BR",
  };
  const serviceCode = String(args.service_code ?? "").trim();
  if (serviceCode) body.ShippingServiceCode = serviceCode;
  return body;
}

const cepText = (cep) => `${cep.slice(0, 5)}-${cep.slice(5)}`;

/**
 * Frenet answer → options sorted by price, plus why other services could not quote.
 * TODO(verify): whether DeliveryTime counts business or calendar days.
 */
function shapeQuote(raw, request) {
  const list = Array.isArray(raw?.ShippingSevicesArray) ? raw.ShippingSevicesArray : [];
  const options = [];
  const unavailable = [];
  for (const s of list) {
    const price = parseNumber(s?.ShippingPrice);
    const label = compact({ carrier: s?.Carrier, service: s?.ServiceDescription });
    if (s?.Error === true || price === null) {
      unavailable.push(
        compact({
          ...label,
          serviceCode: s?.ServiceCode,
          reason: typeof s?.Msg === "string" && s.Msg.trim() ? s.Msg.trim() : null,
        }),
      );
      continue;
    }
    const days = parseNumber(s?.DeliveryTime);
    options.push(
      compact({
        ...label,
        carrierCode: s?.CarrierCode,
        serviceCode: s?.ServiceCode,
        price: brl(price),
        priceText: price === 0 ? "free" : formatBrl(price),
        deliveryDays: days !== null && days >= 0 ? Math.round(days) : null,
        note: typeof s?.Msg === "string" && s.Msg.trim() ? s.Msg.trim() : null,
      }),
    );
  }

  const route = `${cepText(request.SellerCEP)} → ${cepText(request.RecipientCEP)}`;
  if (!options.length) {
    const reasons = [...new Set(unavailable.map((u) => u.reason).filter(Boolean))];
    throw toolError(
      "NOT_FOUND",
      `No carrier on this Frenet account can quote ${route} for these items` +
        `${reasons.length ? ` (${reasons.slice(0, 3).join("; ")})` : ""}. Check the destination ` +
        "CEP with the customer; if it is right, the store team must arrange shipping " +
        "(hand off).",
      { details: { unavailable } },
    );
  }

  options.sort(
    (a, b) => a.price.amount - b.price.amount || (a.deliveryDays ?? 999) - (b.deliveryDays ?? 999),
  );
  const cheapest = options[0];
  const fastest = options
    .filter((o) => o.deliveryDays !== undefined)
    .reduce((best, o) => (!best || o.deliveryDays < best.deliveryDays ? o : best), null);
  const describe = (o) =>
    `${[o.carrier, o.service].filter(Boolean).join(" ")} ${o.priceText}` +
    `${o.deliveryDays !== undefined ? `, ${o.deliveryDays} day${o.deliveryDays === 1 ? "" : "s"}` : ""}`;

  const shown = options.slice(0, MAX_OPTIONS);
  let summary = `${options.length} shipping option${options.length === 1 ? "" : "s"} for ${route}. Cheapest: ${describe(cheapest)}.`;
  if (fastest && fastest !== cheapest) summary += ` Fastest: ${describe(fastest)}.`;
  if (options.length > shown.length) summary += ` Showing the ${shown.length} cheapest.`;

  return {
    origin: cepText(request.SellerCEP),
    destination: cepText(request.RecipientCEP),
    orderValue: brl(request.ShipmentInvoiceValue),
    options: shown,
    ...(unavailable.length ? { unavailable } : {}),
    summary,
    next:
      "Delivery times are in days after the parcel is posted, as the carriers estimate them. " +
      "This is a quote, not a booking.",
  };
}

module.exports = { buildQuoteRequest, buildItems, shapeQuote, MAX_OPTIONS };
