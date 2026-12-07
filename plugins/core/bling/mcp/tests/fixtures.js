/**
 * Bling API v3 payloads shaped after the OpenAPI document's schemas
 * (PedidoVenda, Contato, NotaFiscal, LogisticaObjeto, Produto). Made-up data.
 */

const CONTACT = {
  id: 501,
  nome: "Ana Souza",
  codigo: "C-501",
  situacao: "A",
  numeroDocumento: "123.456.789-09",
  telefone: "(11) 3333-4444",
  celular: "(11) 98765-4321",
  tipo: "F",
  email: "ana@example.com",
  emailNotaFiscal: "",
  endereco: {
    geral: {
      endereco: "Rua das Flores",
      cep: "01310-100",
      bairro: "Centro",
      municipio: "São Paulo",
      uf: "SP",
      numero: "123",
      complemento: "apto 42",
    },
  },
};

const ORDER_SUMMARY = {
  id: 9001,
  numero: 1042,
  numeroLoja: "2000012345678901",
  data: "2026-11-20",
  total: 259.9,
  contato: { id: 501, nome: "Ana Souza", tipoPessoa: "F", numeroDocumento: "123.456.789-09" },
  situacao: { id: 15, valor: 0 },
  loja: { id: 203 },
};

const ORDER = {
  ...ORDER_SUMMARY,
  dataSaida: "2026-11-22",
  dataPrevista: "2026-11-28",
  totalProdutos: 239.9,
  observacoes: "Entregar em horário comercial",
  observacoesInternas: "Cliente VIP",
  desconto: { valor: 0, unidade: "REAL" },
  notaFiscal: { id: 7001 },
  itens: [
    { id: 1, codigo: "CAM-AZ-M", unidade: "UN", quantidade: 2, valor: 119.95, descricao: "Camiseta azul M" },
  ],
  parcelas: [{ id: 1, dataVencimento: "2026-11-20", valor: 259.9, formaPagamento: { id: 3 } }],
  transporte: {
    frete: 20,
    prazoEntrega: 6,
    contato: { id: 77, nome: "Correios" },
    etiqueta: {
      nome: "Ana Souza",
      endereco: "Rua das Flores",
      numero: "123",
      complemento: "apto 42",
      municipio: "São Paulo",
      uf: "SP",
      cep: "01310-100",
      bairro: "Centro",
    },
    volumes: [{ id: 3001, servico: "SEDEX", codigoRastreamento: "QB123456789BR" }],
  },
  intermediador: { cnpj: "03.007.331/0001-41", nomeUsuario: "ANASOUZA123" },
};

const INVOICE = {
  id: 7001,
  tipo: 1,
  situacao: 5,
  numero: "6541",
  serie: 1,
  dataEmissao: "2026-11-21 10:15:00",
  chaveAcesso: "35261112345678000199550010000065411000065410",
  valorNota: 259.9,
  linkDanfe: "https://www.bling.com.br/doc.view.php?id=abc",
  linkPDF: "https://www.bling.com.br/doc.view.php?PDF=true&id=abc",
  numeroPedidoLoja: "2000012345678901",
  contato: {
    id: 501,
    nome: "Ana Souza",
    numeroDocumento: "123.456.789-09",
    telefone: "(11) 98765-4321",
    email: "ana@example.com",
  },
  xml: "<nfe/>",
};

const LOGISTICS_OBJECT = {
  pedidoVenda: { id: 9001 },
  notaFiscal: { id: 7001 },
  servico: { id: 12 },
  rastreamento: {
    codigo: "QB123456789BR",
    descricao: "Objeto em trânsito - por favor aguarde",
    situacao: 1,
    origem: "São Paulo, SP",
    destino: "Campinas, SP",
    ultimaAlteracao: "2026-11-23 08:00:00",
    url: "https://rastreamento.correios.com.br/app/index.php?objeto=QB123456789BR",
  },
  dataSaida: "2026-11-22",
  prazoEntregaPrevisto: 6,
};

const PRODUCT = {
  id: 4001,
  idProdutoPai: 0,
  nome: "Camiseta azul M",
  codigo: "CAM-AZ-M",
  preco: 119.95,
  precoCusto: 40,
  estoque: { saldoVirtualTotal: 7 },
  tipo: "P",
  situacao: "A",
  formato: "S",
  descricaoCurta: "<p>Camiseta de algodão&nbsp;azul</p>",
  imagemURL: "https://cdn.example.com/cam.jpg",
};

/** Routes for the names behind ids every order tool reads. */
const NAME_ROUTES = [
  { path: "/situacoes/15", reply: () => ({ data: { id: 15, nome: "Em andamento" } }) },
  {
    path: "/canais-venda/203",
    reply: () => ({ data: { id: 203, descricao: "Mercado Livre - Loja Ana", tipo: "MercadoLivre", situacao: 1 } }),
  },
];

const clone = (value) => JSON.parse(JSON.stringify(value));

module.exports = { CONTACT, ORDER_SUMMARY, ORDER, INVOICE, LOGISTICS_OBJECT, PRODUCT, NAME_ROUTES, clone };
