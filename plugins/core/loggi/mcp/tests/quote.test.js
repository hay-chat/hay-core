import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { QUOTE, ORIGIN_ENV } = require("./fixtures");
const { buildQuoteRequest, shapeQuote } = require("../lib/quote");

const ARGS = {
  destination_cep: "01310-100",
  destination_street: "Avenida Paulista",
  destination_number: "1578",
  destination_city: "São Paulo",
  destination_state: "são paulo",
  weight_kg: "0,8",
  length_cm: 30,
  width_cm: "20",
  height_cm: 10.2,
  goods_value: "R$ 129,90",
};

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

describe("buildQuoteRequest", () => {
  it("builds the documented body from lenient input", () => {
    expect(buildQuoteRequest(ARGS, ORIGIN_ENV)).toEqual({
      shipFrom: {
        correios: { logradouro: "Alameda Santos, 2400", cep: "01418200", cidade: "São Paulo", uf: "SP" },
      },
      shipTo: {
        correios: {
          logradouro: "Avenida Paulista",
          numero: "1578",
          cep: "01310100",
          cidade: "São Paulo",
          uf: "SP",
        },
      },
      packages: [
        {
          weightG: 800,
          lengthCm: 30,
          widthCm: 20,
          heightCm: 11,
          goodsValue: { currencyCode: "BRL", units: "129", nanos: 900000000 },
        },
      ],
    });
  });

  it("needs the store's full ship-from address", () => {
    const err = thrown(() => buildQuoteRequest(ARGS, { ...ORIGIN_ENV, LOGGI_ORIGIN_STREET: "" }));
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toMatch(/store team/);
  });

  it("refuses bad CEPs, states and missing address parts", () => {
    expect(thrown(() => buildQuoteRequest({ ...ARGS, destination_cep: "123" }, ORIGIN_ENV)).code).toBe(
      "BAD_INPUT",
    );
    expect(thrown(() => buildQuoteRequest({ ...ARGS, destination_state: "XX" }, ORIGIN_ENV)).code).toBe(
      "BAD_INPUT",
    );
    expect(thrown(() => buildQuoteRequest({ ...ARGS, destination_street: " " }, ORIGIN_ENV)).code).toBe(
      "BAD_INPUT",
    );
    expect(thrown(() => buildQuoteRequest({ ...ARGS, weight_kg: "0" }, ORIGIN_ENV)).code).toBe("BAD_INPUT");
    expect(thrown(() => buildQuoteRequest({ ...ARGS, goods_value: "abc" }, ORIGIN_ENV)).code).toBe(
      "BAD_INPUT",
    );
  });

  it("refuses parcels above Loggi's limits as PRECONDITION", () => {
    expect(thrown(() => buildQuoteRequest({ ...ARGS, weight_kg: 31 }, ORIGIN_ENV)).code).toBe(
      "PRECONDITION",
    );
    expect(thrown(() => buildQuoteRequest({ ...ARGS, length_cm: 120 }, ORIGIN_ENV)).code).toBe(
      "PRECONDITION",
    );
  });
});

describe("shapeQuote", () => {
  const request = buildQuoteRequest(ARGS, ORIGIN_ENV);

  it("sorts options by price with cheapest and fastest in the summary", () => {
    const r = shapeQuote(QUOTE, request);
    expect(r.options.map((o) => o.service)).toEqual(["Loggi Econômico", "Loggi Expresso"]);
    expect(r.options[0]).toMatchObject({
      price: { amount: 7.15, currency: "BRL" },
      priceText: "R$ 7,15",
      deliveryDays: 3,
    });
    expect(r.summary).toContain("Cheapest: Loggi Econômico R$ 7,15, 3 days");
    expect(r.summary).toContain("Fastest: Loggi Expresso R$ 12,45, 1 day");
    expect(r.destination).toBe("01310-100 São Paulo/SP");
    expect(JSON.stringify(r)).not.toMatch(/baseAmount|taxesAndFees|icms/);
  });

  it("also reads packagesQuotations as an object, as the schema documents it", () => {
    const r = shapeQuote({ packagesQuotations: QUOTE.packagesQuotations[0] }, request);
    expect(r.options).toHaveLength(2);
  });

  it("answers NOT_FOUND when Loggi has no service", () => {
    const err = thrown(() => shapeQuote({ packagesQuotations: [{ quotations: [] }] }, request));
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toMatch(/hand off/);
  });
});
