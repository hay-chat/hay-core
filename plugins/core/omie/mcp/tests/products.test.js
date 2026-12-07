import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, fault, resetOmie, requests } = require("./harness");
const { registerProductTools } = require("../tools/products");

let server;
beforeEach(() => {
  resetOmie();
  server = createFakeServer();
  registerProductTools(server);
});

const error = (res) => JSON.parse(res.text);
const product = (over = {}) => ({
  codigo_produto: 4422421,
  codigo: "CAD-001",
  descricao: "Cadeira de escritório",
  valor_unitario: 450,
  ...over,
});
const products = (list) => ({ pagina: 1, total_de_paginas: 1, produto_servico_resumido: list });

describe("omie_search_products", () => {
  it("finds by code and reads the stock of all matches in one call, without cost", async () => {
    const { calls } = mockFetch([
      { service: "geral/produtos", call: "ListarProdutosResumido", reply: () => products([product()]) },
      {
        service: "estoque/consulta",
        call: "ListarPosEstoque",
        reply: () => ({
          produtos: [
            { nCodProd: 4422421, nSaldo: 7, reservado: 2, nPendente: 1, nCMC: 210 },
            { nCodProd: 4422421, nSaldo: 3, reservado: 0, nPendente: 0, nCMC: 210 },
          ],
        }),
      },
    ]);
    const res = await server.call("omie_search_products", { query: "CAD-001" });
    expect(requests(calls)).toEqual(["geral/produtos ListarProdutosResumido", "estoque/consulta ListarPosEstoque"]);
    expect(calls[0].param).toMatchObject({ produtosPorCodigo: [{ codigo: "CAD-001" }], inativo: "N" });
    expect(calls[1].param.lista_produtos).toEqual([{ nCodProd: 4422421 }]);
    expect(calls[1].param.dDataPosicao).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect(res.data.products[0]).toEqual({
      product_id: 4422421,
      code: "CAD-001",
      name: "Cadeira de escritório",
      price: 450,
      currency: "BRL",
      stock: { balance: 10, reserved: 2, inOpenOrders: 1 },
    });
    expect(res.text).not.toMatch(/210|CMC/);
    expect(res.data.summary).toBe("Cadeira de escritório: R$ 450.00, 10 in stock.");
  });

  it("falls back from code to a name search, and searches barcodes by EAN", async () => {
    const { calls } = mockFetch([
      {
        service: "geral/produtos",
        call: "ListarProdutosResumido",
        reply: ({ param }) =>
          param.filtrar_apenas_descricao || param.ean ? products([product()]) : { status: 500, body: fault("Não existem registros para a página [1]!") },
      },
      { service: "estoque/consulta", call: "ListarPosEstoque", reply: () => ({ produtos: [] }) },
    ]);
    await server.call("omie_search_products", { query: "cadeira" });
    expect(calls.filter((c) => c.call === "ListarProdutosResumido").map((c) => c.param.filtrar_apenas_descricao ?? "code")).toEqual([
      "code",
      "%cadeira%",
    ]);
    await server.call("omie_search_products", { query: "7891234567895" });
    expect(calls.filter((c) => c.call === "ListarProdutosResumido").at(-1).param.ean).toBe("7891234567895");
  });

  it("still answers prices when the stock cannot be read", async () => {
    mockFetch([
      { service: "geral/produtos", call: "ListarProdutosResumido", reply: () => products([product()]) },
      { service: "estoque/consulta", call: "ListarPosEstoque", reply: () => ({ status: 500, body: fault("Falha interna") }) },
    ]);
    const res = await server.call("omie_search_products", { query: "CAD-001" });
    expect(res.data.stockUnavailable).toBe(true);
    expect(res.data.summary).toMatch(/do not promise availability/);
  });

  it("caps the list at 5 and says how many more there are", async () => {
    mockFetch([
      {
        service: "geral/produtos",
        call: "ListarProdutosResumido",
        reply: () => products(Array.from({ length: 8 }, (_, i) => product({ codigo_produto: i + 1, codigo: `P${i}` }))),
      },
      { service: "estoque/consulta", call: "ListarPosEstoque", reply: () => ({ produtos: [] }) },
    ]);
    const res = await server.call("omie_search_products", { query: "cadeira gamer" });
    expect(res.data.products).toHaveLength(5);
    expect(res.data.moreMatches).toBe(3);
  });

  it("answers NOT_FOUND, and maps a rate limit", async () => {
    mockFetch([]);
    expect(error(await server.call("omie_search_products", { query: "xyzw" })).code).toBe("NOT_FOUND");
    resetOmie();
    mockFetch([
      { service: "geral/produtos", call: "ListarProdutosResumido", reply: () => ({ status: 425, body: null }) },
    ]);
    expect(error(await server.call("omie_search_products", { query: "abc def" })).code).toBe("RATE_LIMITED");
  });
});
