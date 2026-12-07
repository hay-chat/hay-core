/**
 * intelipost_quote_shipping: request building, option shaping, refusals.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, okBody, errorBody, NOBODY } = require("./harness");
const { quoteContent } = require("./fixtures");
const { registerShippingTools } = require("../tools/shipping");

const TOOL = "intelipost_quote_shipping";
const PATH = "/api/v1/quote_by_product";
const item = { weight_kg: "0,5", length_cm: 20, height_cm: 5, width_cm: 15, unit_price: "89,90" };

let server;
beforeEach(() => {
  process.env.INTELIPOST_API_KEY = "key-1";
  process.env.INTELIPOST_ORIGIN_CEP = "04012080";
  server = createFakeServer();
  registerShippingTools(server);
});

describe("intelipost_quote_shipping", () => {
  it("posts one product per item and returns the offered options, cheapest first", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: PATH, reply: () => okBody(quoteContent()) },
    ]);
    const res = await server.call(
      TOOL,
      { destination_cep: "04304-011", items: [{ ...item, quantity: 2, sku: "SKU1" }] },
      NOBODY,
    );
    expect(res.error).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      origin_zip_code: "04012080",
      destination_zip_code: "04304011",
      products: [
        {
          weight: 0.5,
          length: 20,
          height: 5,
          width: 15,
          cost_of_goods: 89.9,
          quantity: 2,
          sku_id: "SKU1",
        },
      ],
    });
    expect(res.data.options.map((o) => o.service)).toEqual(["Econômico", "Expresso"]);
    expect(res.data.options[0]).toMatchObject({
      carrier: "Correios",
      price: { amount: 34.7, currency: "BRL" },
      businessDays: 9,
      estimatedDate: "2030-12-08",
    });
    expect(res.text).not.toContain("provider_shipping_cost");
    expect(res.text).not.toContain("Hidden");
    expect(res.data.summary).toContain("Cheapest: Econômico (Correios) R$ 34,70, 9 business days");
    expect(res.data.summary).toContain("Fastest: Expresso (Correios) R$ 40,50, 4 business days");
  });

  it("uses an origin CEP passed in the call over the settings", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: PATH, reply: () => okBody(quoteContent()) },
    ]);
    await server.call(TOOL, {
      destination_cep: "04304011",
      origin_cep: "80010-000",
      items: [item],
    });
    expect(calls[0].body.origin_zip_code).toBe("80010000");
  });

  it("marks free shipping", async () => {
    mockFetch([
      {
        method: "POST",
        path: PATH,
        reply: () =>
          okBody(
            quoteContent([
              { description: "Grátis", final_shipping_cost: 0, delivery_estimate_business_days: 5 },
            ]),
          ),
      },
    ]);
    const res = await server.call(TOOL, { destination_cep: "04304011", items: [item] });
    expect(res.data.options[0].free).toBe(true);
    expect(res.data.summary).toContain("Grátis free");
  });

  it("refuses bad input and a missing origin before calling Intelipost", async () => {
    const { calls } = mockFetch([]);
    expect((await server.call(TOOL, { destination_cep: "123", items: [item] })).error.code).toBe(
      "BAD_INPUT",
    );
    expect(
      (await server.call(TOOL, { destination_cep: "04304011", items: [{ ...item, weight_kg: 0 }] }))
        .error.details.field,
    ).toBe("items[0].weight_kg");
    expect((await server.call(TOOL, { destination_cep: "04304011", items: [] })).error.code).toBe(
      "BAD_INPUT",
    );
    delete process.env.INTELIPOST_ORIGIN_CEP;
    expect(
      (await server.call(TOOL, { destination_cep: "04304011", items: [item] })).error.code,
    ).toBe("PRECONDITION");
    expect(calls).toHaveLength(0);
  });

  it("answers NOT_FOUND when no option is offered, and relays Intelipost's refusal", async () => {
    mockFetch([{ method: "POST", path: PATH, reply: () => okBody(quoteContent([])) }]);
    const none = await server.call(TOOL, { destination_cep: "04304011", items: [item] });
    expect(none.error.code).toBe("NOT_FOUND");
    expect(none.error.message).toContain("04304-011");

    mockFetch([
      {
        method: "POST",
        path: PATH,
        reply: () => ({
          status: 400,
          body: errorBody("Sem opções de entrega viável.", "quote.no.delivery.options"),
        }),
      },
    ]);
    const refused = await server.call(TOOL, { destination_cep: "04304011", items: [item] });
    expect(refused.error.code).toBe("BAD_INPUT");
    expect(refused.error.message).toContain("Sem opções de entrega viável");
  });
});
