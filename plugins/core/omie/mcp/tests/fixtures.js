/** Omie records shaped like the documented responses, with overridable fields. */

const client = (over = {}) => ({
  codigo_cliente_omie: 3792227,
  razao_social: "Maria Souza",
  nome_fantasia: "Maria Souza",
  cnpj_cpf: "123.456.789-09",
  email: "maria@example.com",
  telefone1_ddd: "11",
  telefone1_numero: "99999-0000",
  endereco: "Rua das Flores",
  endereco_numero: "100",
  complemento: "apto 12",
  bairro: "Centro",
  cidade: "SAO PAULO (SP)",
  estado: "SP",
  cep: "01001-000",
  inativo: "N",
  ...over,
});

const clientList = (clients, over = {}) => ({
  pagina: 1,
  total_de_paginas: 1,
  registros: clients.length,
  total_de_registros: clients.length,
  clientes_cadastro: clients,
  ...over,
});

const order = (over = {}) => ({
  cabecalho: {
    codigo_pedido: 25953530,
    numero_pedido: "1042",
    codigo_cliente: 3792227,
    data_previsao: "05/12/2026",
    etapa: "20",
    quantidade_itens: 1,
    ...(over.cabecalho || {}),
  },
  det: [
    {
      produto: {
        codigo: "CAD-001",
        descricao: "Cadeira de escritório",
        quantidade: 2,
        valor_unitario: 450,
        valor_total: 900,
      },
    },
  ],
  frete: { valor_frete: 35, codigo_rastreio: "BR123456789BR", link_rastreio: "https://rastreio.example/BR123456789BR", ...(over.frete || {}) },
  informacoes_adicionais: { numero_pedido_cliente: "LOJA-77" },
  lista_parcelas: {
    parcela: [{ numero_parcela: 1, valor: 935, data_vencimento: "10/12/2026", descr_meio_pagamento: "Boleto" }],
  },
  total_pedido: { valor_mercadorias: 900, valor_descontos: 0, valor_total_pedido: 935 },
  infoCadastro: { dInc: "01/12/2026", faturado: "N", cancelado: "N", ...(over.infoCadastro || {}) },
});

const orderList = (orders, over = {}) => ({
  pagina: 1,
  total_de_paginas: 1,
  registros: orders.length,
  total_de_registros: orders.length,
  pedido_venda_produto: orders,
  ...over,
});

const stages = () => ({
  cadastros: [
    { cCodOperacao: "01", etapas: [{ cCodigo: "20", cDescricao: "Serviço em execução" }] },
    {
      cCodOperacao: "11",
      etapas: [
        { cCodigo: "10", cDescricao: "Pedido de Venda" },
        { cCodigo: "20", cDescricao: "Separar Estoque" },
      ],
    },
  ],
});

const invoice = (over = {}) => ({
  ide: { nNF: "4127", serie: "1", dEmi: "03/12/2026", ...(over.ide || {}) },
  nfDestInt: { nCodCli: 3792227, cRazao: "Maria Souza", cnpj_cpf: "123.456.789-09" },
  compl: { nIdNF: 777, nIdPedido: 25953530, cChaveNFe: "35261212345678000190550010000041271000000010" },
  total: { ICMSTot: { vNF: 935 } },
  det: [{ prod: { cProd: "CAD-001", xProd: "Cadeira de escritório", qCom: 2, vProd: 900 } }],
});

const nfeDocs = (over = {}) => ({
  cNumNfe: "4127",
  cPdf: "https://app.omie.com.br/danfe/abc.pdf",
  cLinkPortal: "https://portal.omie.com.br/doc/abc",
  cXmlNfe: "<nfeProc>…</nfeProc>",
  cCodStatus: "0",
  ...over,
});

const receivable = (over = {}) => ({
  codigo_lancamento_omie: 9001,
  codigo_cliente_fornecedor: 3792227,
  numero_documento: "4127",
  numero_parcela: "001/001",
  valor_documento: 935,
  data_emissao: "03/12/2026",
  data_vencimento: "10/12/2026",
  status_titulo: "A VENCER",
  numero_pedido: "1042",
  numero_documento_fiscal: "4127",
  boleto: { cGerado: "S", cNumBoleto: "123" },
  ...over,
});

const receivableList = (titles) => ({
  pagina: 1,
  total_de_paginas: 1,
  registros: titles.length,
  total_de_registros: titles.length,
  conta_receber_cadastro: titles,
});

const boleto = (over = {}) => ({
  cLinkBoleto: "https://app.omie.com.br/boleto/xyz.pdf",
  cCodBarras: "23793381286000000000000000000000000000000000",
  cNumBoleto: "123",
  cCodStatus: "0",
  ...over,
});

module.exports = {
  client,
  clientList,
  order,
  orderList,
  stages,
  invoice,
  nfeDocs,
  receivable,
  receivableList,
  boleto,
};
