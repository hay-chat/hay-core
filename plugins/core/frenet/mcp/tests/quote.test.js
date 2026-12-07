import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { QUOTE, makeQuoteService } = require("./fixtures");
const { buildQuoteRequest, shapeQuote, MAX_OPTIONS } = require("../lib/quote");

const ITEM = { weight_kg: 0.5, length_cm: 20, height_cm: 5, width_cm: 15 };
const ARGS = { destination_cep: "01310-100", order_value: 129.9, items: [ITEM] };

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("buildQuoteRequest", () => {
  it("builds the Frenet body with the store's origin CEP and quantity 1 by default", () => {
    expect(buildQuoteRequest(ARGS, "80010-000")).toEqual({
      SellerCEP: "80010000",
      RecipientCEP: "01310100",
      ShipmentInvoiceValue: 129.9,
      RecipientCountry: "BR",
      ShippingItemArray: [{ Weight: 0.5, Length: 20, Height: 5, Width: 15, Quantity: 1 }],
    });
  });

  it("accepts Brazilian numbers, an explicit origin, a SKU and a service code", () => {
    const body = buildQuoteRequest(
      {
        ...ARGS,
        origin_cep: "30.130-010",
        order_value: "R$ 1.299,90",
        service_code: " 03220 ",
        items: [
          {
            weight_kg: "0,35",
            length_cm: "20",
            height_cm: "5",
            width_cm: "15",
            quantity: 2,
            sku: " CAM-01 ",
          },
        ],
      },
      "80010000",
    );
    expect(body.SellerCEP).toBe("30130010");
    expect(body.ShipmentInvoiceValue).toBe(1299.9);
    expect(body.ShippingServiceCode).toBe("03220");
    expect(body.ShippingItemArray).toEqual([
      { Weight: 0.35, Length: 20, Height: 5, Width: 15, Quantity: 2, SKU: "CAM-01" },
    ]);
  });

  it("refuses a missing origin with PRECONDITION and bad CEPs with BAD_INPUT", () => {
    expect(thrown(() => buildQuoteRequest(ARGS, "")).code).toBe("PRECONDITION");
    const dest = thrown(() =>
      buildQuoteRequest({ ...ARGS, destination_cep: "0131-100" }, "80010000"),
    );
    expect(dest.code).toBe("BAD_INPUT");
    expect(dest.details.field).toBe("destination_cep");
    const origin = thrown(() => buildQuoteRequest({ ...ARGS, origin_cep: "abc" }, "80010000"));
    expect(origin.details.field).toBe("origin_cep");
  });

  it("refuses items without weight or dimensions, bad quantities and a bad value", () => {
    const bad = [
      { ...ARGS, items: [] },
      { ...ARGS, items: [{ ...ITEM, weight_kg: 0 }] },
      { ...ARGS, items: [{ ...ITEM, width_cm: undefined }] },
      { ...ARGS, items: [{ ...ITEM, height_cm: "alto" }] },
      { ...ARGS, items: [{ ...ITEM, quantity: 0 }] },
      { ...ARGS, items: [{ ...ITEM, quantity: 1.5 }] },
      { ...ARGS, order_value: "grátis" },
      { ...ARGS, order_value: -1 },
    ];
    for (const args of bad) {
      expect(thrown(() => buildQuoteRequest(args, "80010000")).code).toBe("BAD_INPUT");
    }
    expect(thrown(() => buildQuoteRequest(bad[1], "80010000")).details.field).toBe(
      "items[0].weight_kg",
    );
  });
});

describe("shapeQuote", () => {
  const request = buildQuoteRequest(ARGS, "80010000");

  it("sorts options by price, names cheapest and fastest, and lists unavailable services", () => {
    const r = shapeQuote(QUOTE, request);
    expect(r.options.map((o) => o.service)).toEqual(["PAC", "SEDEX"]);
    expect(r.options[0]).toEqual({
      carrier: "Correios",
      service: "PAC",
      carrierCode: "COR",
      serviceCode: "03298",
      price: { amount: 23.45, currency: "BRL" },
      priceText: "R$ 23,45",
      deliveryDays: 7,
    });
    expect(r.unavailable).toEqual([
      {
        carrier: "Jadlog",
        service: ".Package",
        serviceCode: "JAD_EXP",
        reason: "CEP de destino não atendido",
      },
    ]);
    expect(r.summary).toMatch(/Cheapest: Correios PAC R\$ 23,45, 7 days/);
    expect(r.summary).toMatch(/Fastest: Correios SEDEX R\$ 41,90, 2 days/);
    expect(r.origin).toBe("80010-000");
    expect(r.destination).toBe("01310-100");
  });

  it("never exposes the carrier's original price (store-internal)", () => {
    expect(JSON.stringify(shapeQuote(QUOTE, request))).not.toMatch(/30\.00|Original/);
  });

  it("labels free shipping and reads comma prices", () => {
    const r = shapeQuote(
      {
        ShippingSevicesArray: [
          makeQuoteService({ ShippingPrice: "0,00" }),
          makeQuoteService({ ServiceCode: "x", ShippingPrice: "12,30" }),
        ],
      },
      request,
    );
    expect(r.options[0].priceText).toBe("free");
    expect(r.options[1].price.amount).toBe(12.3);
  });

  it("caps the options list", () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      makeQuoteService({ ServiceCode: `S${i}`, ShippingPrice: String(10 + i) }),
    );
    const r = shapeQuote({ ShippingSevicesArray: many }, request);
    expect(r.options).toHaveLength(MAX_OPTIONS);
    expect(r.summary).toMatch(/Showing the 15 cheapest/);
  });

  it("answers NOT_FOUND with the carriers' reasons when nothing can quote", () => {
    for (const raw of [
      { ShippingSevicesArray: [makeQuoteService({ Error: true, Msg: "CEP de destino inválido" })] },
      { ShippingSevicesArray: [] },
      {},
    ]) {
      const err = thrown(() => shapeQuote(raw, request));
      expect(err.code).toBe("NOT_FOUND");
      expect(err.message).toMatch(/80010-000 → 01310-100/);
    }
    const err = thrown(() =>
      shapeQuote(
        {
          ShippingSevicesArray: [makeQuoteService({ Error: true, Msg: "CEP de destino inválido" })],
        },
        request,
      ),
    );
    expect(err.message).toMatch(/CEP de destino inválido/);
  });
});
