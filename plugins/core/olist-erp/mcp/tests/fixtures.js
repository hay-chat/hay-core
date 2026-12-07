/**
 * Olist ERP v3 objects, cut down from the OpenAPI schemas
 * (ObterPedidoModelResponse, ListagemPedidoModelResponse,
 * ObterNotaFiscalModelResponse, ListagemContatoModelResponse,
 * ListagemProdutosResponseModel, ObterEstoqueProdutoModelResponse).
 * Values are made up.
 */

const customer = (overrides = {}) => ({
  id: 501,
  nome: "Maria Souza",
  codigo: "C-501",
  tipoPessoa: "F",
  cpfCnpj: "123.456.789-09",
  telefone: "(11) 3333-0000",
  celular: "(11) 99999-0000",
  email: "maria@example.com",
  endereco: {
    endereco: "Rua das Flores",
    numero: "100",
    complemento: "apto 12",
    bairro: "Centro",
    municipio: "São Paulo",
    cep: "01001-000",
    uf: "SP",
    pais: "Brasil",
  },
  ...overrides,
});

function order(overrides = {}) {
  return {
    id: 9001,
    numeroPedido: 1042,
    idNotaFiscal: 7001,
    dataFaturamento: "2026-11-20",
    valorTotalProdutos: 189.9,
    valorTotalPedido: 209.8,
    cliente: customer(),
    enderecoEntrega: {
      endereco: "Rua das Flores",
      numero: "100",
      municipio: "São Paulo",
      uf: "SP",
      pais: "Brasil",
      nomeDestinatario: "Maria Souza",
    },
    ecommerce: {
      id: 3,
      nome: "Loja Nuvemshop",
      numeroPedidoEcommerce: "NS-55821",
      numeroPedidoCanalVenda: null,
      canalVenda: "Nuvemshop",
    },
    transportador: {
      id: 40,
      nome: "Correios",
      fretePorConta: "R",
      formaEnvio: { id: 1, nome: "PAC" },
      codigoRastreamento: "QB123456789BR",
      urlRastreamento: "https://rastreamento.correios.com.br/app/index.php?objeto=QB123456789BR",
    },
    pagamento: {
      formaRecebimento: { id: 2, nome: "Cartão de crédito" },
      meioPagamento: { id: 5, nome: "Pagar.me" },
      condicaoPagamento: "3x",
      parcelas: [{ valor: 69.93 }, { valor: 69.93 }, { valor: 69.94 }],
    },
    itens: [
      {
        produto: { id: 301, sku: "CAM-AZ-M", descricao: "Camiseta azul M", tipo: "P" },
        quantidade: 2,
        valorUnitario: 94.95,
      },
    ],
    situacao: 5,
    data: "2026-11-19",
    dataEntrega: null,
    valorDesconto: 0,
    valorFrete: 19.9,
    dataPrevista: "2026-11-28",
    dataEnvio: "2026-11-21 10:00:00",
    observacoes: "Entregar em horário comercial",
    observacoesInternas: "Cliente VIP",
    notaFiscal: {
      id: 7001,
      numero: "4127",
      serie: "1",
      chaveAcesso: "35261112345678000190550010000041271000041270",
      dataEmissao: "2026-11-20",
      horaEmissao: "14:02:00",
      valor: 209.8,
      situacao: "6",
    },
    marcadores: [{ descricao: "nuvemshop" }],
    ...overrides,
  };
}

/** The list row of an order (GET /pedidos). */
function orderRow(overrides = {}) {
  const o = order();
  return {
    id: o.id,
    situacao: o.situacao,
    numeroPedido: o.numeroPedido,
    ecommerce: o.ecommerce,
    dataCriacao: "2026-11-19 09:12:00",
    dataPrevista: o.dataPrevista,
    cliente: customer(),
    valor: "209.80",
    transportador: o.transportador,
    origemPedido: 0,
    ...overrides,
  };
}

function invoice(overrides = {}) {
  return {
    id: 7001,
    situacao: "6",
    tipo: "S",
    numero: "4127",
    serie: "1",
    chaveAcesso: "35261112345678000190550010000041271000041270",
    dataEmissao: "2026-11-20",
    cliente: customer(),
    valor: 209.8,
    codigoRastreamento: "QB123456789BR",
    urlRastreamento: "https://rastreamento.correios.com.br/app/index.php?objeto=QB123456789BR",
    qtdVolumes: 1,
    ecommerce: { numeroPedidoEcommerce: "NS-55821" },
    itens: [{ codigo: "CAM-AZ-M", descricao: "Camiseta azul M", quantidade: 2 }],
    ...overrides,
  };
}

function contact(overrides = {}) {
  return { ...customer(), situacao: "B", ...overrides };
}

function product(overrides = {}) {
  return {
    id: 301,
    sku: "CAM-AZ-M",
    descricao: "Camiseta azul M",
    tipo: "S",
    situacao: "A",
    unidade: "UN",
    gtin: "7891234567895",
    precos: { preco: 99.9, precoPromocional: 94.95, precoCusto: 40, precoCustoMedio: 41 },
    tipoVariacao: "N",
    categoria: { id: 1, nome: "Camisetas", caminhoCompleto: "Roupas >> Camisetas" },
    ...overrides,
  };
}

function stock(overrides = {}) {
  return {
    id: 301,
    nome: "Camiseta azul M",
    codigo: "CAM-AZ-M",
    unidade: "UN",
    saldo: 12,
    reservado: 2,
    disponivel: 10,
    ...overrides,
  };
}

const list = (itens) => ({ itens, paginacao: { limit: 100, offset: 0, total: itens.length } });

module.exports = { customer, order, orderRow, invoice, contact, product, stock, list };
