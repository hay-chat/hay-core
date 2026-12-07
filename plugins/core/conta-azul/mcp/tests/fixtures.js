/**
 * Conta Azul API payloads shaped after the OpenAPI documents (Pessoas, Vendas,
 * Financeiro, Produtos, Serviços) at developers.contaazul.com. Made-up data.
 */

const PERSON_ID = "35473eec-4e74-11ee-b500-9f61de8a8b8b";
const OTHER_ID = "99999999-4e74-11ee-b500-9f61de8a8b8b";
const SALE_ID = "0a1b2c3d-0000-4000-8000-000000001042";
const EVENT_ID = "ff6029f4-19ed-4b97-bd5b-302d3b76d654";

const PERSON = {
  id: PERSON_ID,
  nome: "Ana Souza",
  tipo_pessoa: "Física",
  documento: "123.456.789-09",
  email: "ana@example.com, ana.souza@work.example",
  telefone_celular: "(11) 98765-4321",
  telefone_comercial: "(11) 3333-4444",
  contato_cobranca_faturamento: { emails: ["financeiro@example.com"], whatsapp: "" },
  enderecos: [{ cidade: "São Paulo", estado: "SP", logradouro: "Rua das Flores", numero: "123", cep: "01310-100" }],
  ativo: true,
  perfis: [{ tipo_perfil: "Cliente" }],
};

const OTHER_PERSON = {
  id: OTHER_ID,
  nome: "Eva Lima",
  tipo_pessoa: "Física",
  documento: "987.654.321-00",
  email: "eva@example.com",
  telefone_celular: "(21) 91111-2222",
  ativo: true,
};

const SALE_SUMMARY = {
  id: SALE_ID,
  numero: 1042,
  data: "2026-11-20",
  total: 450.5,
  tipo: "SALE",
  cliente: { id: PERSON_ID, nome: "Ana Souza", email: "ana@example.com" },
  situacao: { nome: "APROVADO", descricao: "Aprovado" },
  origem: "API",
};

const SALE = {
  cliente: { uuid: PERSON_ID, tipo_pessoa: "Física", documento: "12345678909", nome: "Ana Souza" },
  evento_financeiro: { id: EVENT_ID },
  vendedor: { id: "v-1", nome: "Carlos" },
  venda: {
    id: SALE_ID,
    numero: 1042,
    status: "EM_ANDAMENTO",
    data_compromisso: "2026-11-20",
    id_cliente: PERSON_ID,
    composicao_valor: { valor_bruto: 470.5, desconto: 20, frete: 0, valor_liquido: 450.5 },
    condicao_pagamento: { tipo_pagamento: "BOLETO_BANCARIO", parcelas: [] },
    tipo_pendencia: { nome: "NENHUMA" },
    situacao: { nome: "APROVADO", descricao: "Aprovado", ativado: true },
  },
};

const SALE_ITEMS = {
  itens: [
    { id: "i-1", nome: "Consultoria (hora)", tipo: "SERVICO", quantidade: 3, valor: 150, custo: 40 },
    { id: "i-2", nome: "Cabo HDMI", tipo: "PRODUTO", quantidade: 1, valor: 20.5, custo: 8 },
  ],
  itens_totais: 2,
};

const CHARGE_BOLETO = {
  id: "c-1",
  url: "https://pagamento.contaazul.example/boleto/c-1",
  tipo_solicitacao_cobranca: "BOLETO_REGISTRADO",
  status_solicitacao_cobranca: "REGISTRADO",
  data_vencimento: "2026-12-20",
};

const INSTALLMENT_OPEN = {
  id: "p-1",
  indice: 1,
  descricao: "Venda 1042 - parcela 1/2",
  data_vencimento: "2099-12-20",
  status: "PENDENTE",
  metodo_pagamento: "BOLETO_BANCARIO",
  valor_composicao: { valor_liquido: 225.25 },
  valor_pago: 0,
  nao_pago: 225.25,
  id_ultimo_solicitacao_cobranca: "c-1",
  solicitacoes_cobrancas: [
    { ...CHARGE_BOLETO, id: "c-0", status_solicitacao_cobranca: "CANCELADO", url: "https://old.example/c-0" },
    CHARGE_BOLETO,
  ],
};

const INSTALLMENT_PAID = {
  id: "p-0",
  indice: 0,
  descricao: "Venda 1042 - parcela 0/2",
  data_vencimento: "2026-11-20",
  status: "QUITADO",
  metodo_pagamento: "PIX_COBRANCA",
  valor_composicao: { valor_liquido: 225.25 },
  valor_pago: 225.25,
  nao_pago: 0,
  solicitacoes_cobrancas: [
    { id: "c-p", url: "https://pix.example/c-p", tipo_solicitacao_cobranca: "PIX_COBRANCA", status_solicitacao_cobranca: "QUITADO" },
  ],
};

const RECEIVABLES = {
  itens: [
    {
      id: "p-1",
      descricao: "Venda 1042 - parcela 1/2",
      data_vencimento: "2099-12-20",
      total: 225.25,
      pago: 0,
      nao_pago: 225.25,
      status: "PENDING",
      status_traduzido: "Pendente",
      cliente: { id: PERSON_ID, nome: "Ana Souza" },
    },
    {
      id: "p-2",
      descricao: "Mensalidade outubro",
      data_vencimento: "2026-10-10",
      total: 99.9,
      pago: 0,
      nao_pago: 99.9,
      status: "OVERDUE",
      cliente: { id: PERSON_ID, nome: "Ana Souza" },
    },
    {
      id: "p-x",
      descricao: "Someone else's",
      data_vencimento: "2026-10-11",
      total: 10,
      nao_pago: 10,
      status: "PENDING",
      cliente: { id: OTHER_ID, nome: "Eva Lima" },
    },
  ],
  itens_totais: 3,
};

const PRODUCTS = {
  items: [
    { id: "prod-1", nome: "Cabo HDMI 2m", codigo: "HDMI-2", ean: "7891234567895", valor_venda: 20.5, saldo: 12, custo_medio: 8 },
    { id: "prod-2", nome: "Cabo HDMI 5m", codigo: "HDMI-5", valor_venda: 35, saldo: 0, custo_medio: 14 },
  ],
  totalItems: 2,
};

const SERVICES = [
  {
    itens: [
      { id: "srv-1", codigo: "CONS-H", descricao: "Consultoria (hora)", preco: 150, custo: 40, status: "ATIVO" },
      { id: "srv-2", codigo: "CONS-OLD", descricao: "Consultoria antiga", preco: 100, status: "INATIVO" },
    ],
    paginacao: { pagina_atual: 1, tamanho_pagina: 20, total_itens: 2, total_paginas: 1 },
  },
];

module.exports = {
  PERSON_ID,
  OTHER_ID,
  SALE_ID,
  EVENT_ID,
  PERSON,
  OTHER_PERSON,
  SALE_SUMMARY,
  SALE,
  SALE_ITEMS,
  INSTALLMENT_OPEN,
  INSTALLMENT_PAID,
  RECEIVABLES,
  PRODUCTS,
  SERVICES,
};
