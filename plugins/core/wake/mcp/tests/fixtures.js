/**
 * Fixtures shaped after the response examples in the Wake Commerce reference
 * (https://wakecommerce.readme.io/reference/retorna-um-pedido-especifico and siblings).
 */

process.env.WAKE_API_TOKEN = "store-token";

const STATUSES = [
  { situacaoPedidoId: 1, nome: "Aguardando Pagamento", descricao: "Pedido aguardando pagamento", observacao: "" },
  { situacaoPedidoId: 2, nome: "Pago", descricao: "Pagamento confirmado", observacao: "" },
  { situacaoPedidoId: 3, nome: "Enviado", descricao: "Pedido com a transportadora", observacao: "" },
  { situacaoPedidoId: 4, nome: "Cancelado", descricao: "Pedido cancelado", observacao: "" },
];

const PAYMENT_METHODS = [
  { formaPagamentoId: 11813, nome: "5 - MercadoPago - Cartão", nomeExibicao: "Cartão Mercado Pago", descricao: "" },
  { formaPagamentoId: 14406, nome: "62 - Gateway - Pix", nomeExibicao: "Novo Gateway - Pix", descricao: "" },
];

function order(overrides = {}) {
  return {
    pedidoId: 2042,
    situacaoPedidoId: 2,
    tipoRastreamentoPedido: "SemRastreamento",
    transacaoId: 991,
    data: "2026-11-30T12:28:05.704Z",
    dataPagamento: "2026-11-30T12:40:00.000Z",
    dataUltimaAtualizacao: "2026-12-01T09:00:00.000Z",
    valorFrete: 21.38,
    valorTotalPedido: 171.28,
    valorDesconto: 10,
    cupomDesconto: "BEMVINDO10",
    valorSubTotalSemDescontos: 159.9,
    retiradaLojaId: 0,
    dataEstimadaEntrega: "2026-12-08T00:00:00",
    usuario: {
      usuarioId: 374362,
      tipoPessoa: "Fisica",
      nome: "Ana Souza",
      cpf: "140.937.717-23",
      email: "ana@example.com",
      rg: "1234578",
      telefoneResidencial: "",
      telefoneCelular: "21987654321",
      telefoneComercial: "",
      cnpj: "",
      listaInformacaoCadastral: [{ chave: "segmento", valor: "vip-interno" }],
    },
    pedidoEndereco: [
      {
        tipo: "Entrega",
        nome: "Ana Souza",
        endereco: "Avenida Nova York",
        numero: "1",
        complemento: "",
        logradouro: "Avenida Nova York",
        bairro: "Bonsucesso",
        cidade: "Rio de Janeiro",
        estado: "RJ",
        cep: "21041040",
        pais: "Brasil",
      },
    ],
    frete: {
      freteContrato: "Correios PAC",
      valorFreteCliente: 21.38,
      valorFreteEmpresa: 18,
      prazoEnvio: 7,
      prazoEnvioTexto: "7 dias úteis",
      retiradaLojaId: 0,
      servico: { nome: "PAC", transportadora: "Correios", token: "svc-secret" },
    },
    itens: [
      {
        produtoVarianteId: 223344,
        sku: "724683",
        nome: "Tênis Corrida Azul 38",
        quantidade: 1,
        precoCusto: 60,
        precoVenda: 159.9,
        precoPor: 159.9,
        valorItem: 159.9,
        isBrinde: false,
        atributos: [{ produtoVarianteAtributoNome: "Tamanho", produtoVarianteAtributoValor: "38" }],
      },
    ],
    pagamento: [
      {
        formaPagamentoId: 11813,
        numeroParcelas: 3,
        valorParcela: 57.09,
        valorDesconto: 0,
        valorJuros: 0,
        valorTotal: 171.28,
        boleto: { urlBoleto: "", codigoDeBarras: "" },
        pix: { qrCode: "", qrCodeExpiracao: "0001-01-01T00:00:00" },
        cartaoCredito: [
          {
            numeroCartao: "5555********4444",
            nomeTitular: "ANA SOUZA",
            codigoSeguranca: "123",
            token: "card-token",
            bandeira: "Mastercard",
          },
        ],
      },
    ],
    observacao: [
      { observacao: "Cliente pediu embrulho", usuario: "maria@loja.com", data: "2026-11-30T13:00:00Z", publica: true },
      { observacao: "Fraude? checar com financeiro", usuario: "joao@loja.com", data: "2026-11-30T13:05:00Z", publica: false },
    ],
    ...overrides,
  };
}

const HISTORY = {
  situacoes: [
    { situacaoPedidoId: 2, nome: "Pago", dataAtualizacao: "2026-11-30T12:40:00Z" },
    { situacaoPedidoId: 1, nome: "Aguardando Pagamento", dataAtualizacao: "2026-11-30T12:28:05Z" },
  ],
};

function tracking(overrides = {}) {
  return {
    cotacaoFilha: { nome: "PAC", prazo: 7 },
    loja: "loja-teste",
    pedidoRastreamentoId: 77,
    dataAtualizacao: "2026-12-01T10:00:00Z",
    notaFiscal: "12345",
    serieNF: "1",
    cfop: 5102,
    dataEnviado: "2026-12-01T10:00:00Z",
    urlNFE: "https://nfe.example.com/danfe/12345",
    chaveAcessoNFE: "33261212345678000199550010000123451000123456",
    rastreamento: "AA123456789BR",
    urlRastreamento: "https://rastreamento.correios.com.br/app/index.php?objeto=AA123456789BR",
    urlRastreamentoContratofrete: "",
    transportadora: "Correios",
    dataEntrega: "0001-01-01T00:00:00",
    dataEstimadaEntrega: "2026-12-08T00:00:00",
    xmlNfe: "<nfe/>",
    ...overrides,
  };
}

/**
 * Routes for one order. `trackingReply` overrides the rastreamento reply
 * (a body, or `{ status, body }`).
 */
function orderRoutes(o, { trackingReply } = {}) {
  return [
    { method: "GET", path: `/pedidos/${o.pedidoId}`, reply: () => o },
    { method: "GET", path: `/pedidos/${o.pedidoId}/historicoSituacao`, reply: () => HISTORY },
    {
      method: "GET",
      path: `/pedidos/${o.pedidoId}/rastreamento`,
      reply: () => (trackingReply === undefined ? { status: 422, body: { resultadoOperacao: false, codigo: 15012, mensagem: "Rastreamento não encontrado" } } : trackingReply),
    },
    { method: "GET", path: "/situacoesPedido", reply: () => STATUSES },
    { method: "GET", path: "/formasPagamento", reply: () => PAYMENT_METHODS },
  ];
}

function user(overrides = {}) {
  return {
    usuarioId: 374362,
    bloqueado: false,
    tipoPessoa: "Fisica",
    nome: "Ana Souza",
    cpf: "140.937.717-23",
    email: "ana@example.com",
    rg: "1234578",
    telefoneResidencial: "",
    telefoneCelular: "21987654321",
    telefoneComercial: "",
    dataNascimento: "1980-10-01T00:00:00",
    razaoSocial: "",
    cnpj: "",
    dataCriacao: "2022-07-26T08:16:18.87",
    listaInformacaoCadastral: [{ chave: "segmento", valor: "vip-interno" }],
    aprovado: true,
    ...overrides,
  };
}

function variant(overrides = {}) {
  return {
    produtoVarianteId: 223344,
    produtoId: 29,
    sku: "724683",
    nome: "Tênis Corrida Azul 38",
    nomeProdutoPai: "Tênis Corrida Azul",
    urlProduto: "https://loja.example.com/produto/tenis-corrida-azul-29",
    fabricante: "Passo Leve",
    precoCusto: 60,
    precoDe: 199.9,
    precoPor: 159.9,
    prazoEntrega: 0,
    valido: true,
    exibirSite: true,
    estoque: [
      { estoqueFisico: 5, estoqueReservado: 1, centroDistribuicaoId: 1, permitePreVenda: false, estoquePreVenda: 0 },
      { estoqueFisico: 2, estoqueReservado: 0, centroDistribuicaoId: 2, permitePreVenda: false, estoquePreVenda: 0 },
    ],
    urlImagem: "https://loja.example.com/img/29.jpg",
    ...overrides,
  };
}

module.exports = { STATUSES, PAYMENT_METHODS, HISTORY, order, tracking, orderRoutes, user, variant };
