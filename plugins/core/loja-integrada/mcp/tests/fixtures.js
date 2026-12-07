/**
 * Fixtures shaped after the examples in the Loja Integrada OpenAPI
 * (https://api-docs.lojaintegrada.com.br/openapi/API-Loja-Integrada.json).
 */

process.env.LOJA_INTEGRADA_API_KEY = "store-key";
process.env.LOJA_INTEGRADA_APP_KEY = "app-key";

const STATUS = {
  pedido_pago: { aprovado: true, cancelado: false, codigo: "pedido_pago", final: false, id: 4, nome: "Pedido Pago", notificar_comprador: true },
  pedido_efetuado: { aprovado: false, cancelado: false, codigo: "pedido_efetuado", final: false, id: 9, nome: "Pedido Efetuado", notificar_comprador: false },
  pedido_enviado: { aprovado: true, cancelado: false, codigo: "pedido_enviado", final: true, id: 11, nome: "Pedido Enviado", notificar_comprador: true },
  faturado: { aprovado: true, cancelado: false, codigo: "faturado", final: false, id: 15, nome: "Faturado", notificar_comprador: true },
  pedido_cancelado: { aprovado: false, cancelado: true, codigo: "pedido_cancelado", final: true, id: 8, nome: "Pedido Cancelado", notificar_comprador: true },
  cancelamento_solicitado: { aprovado: true, cancelado: false, codigo: "cancelamento_solicitado", final: false, id: 14, nome: "Cancelamento Solicitado", notificar_comprador: true },
};

function order(overrides = {}) {
  return {
    numero: 165,
    cliente: {
      cpf: "14093771723",
      cnpj: null,
      email: "ana@example.com",
      id: 34220641,
      nome: "Ana Souza",
      telefone_celular: "21987654321",
      telefone_principal: null,
    },
    cliente_obs: null,
    cupom_desconto: null,
    data_criacao: "2026-11-30T12:28:05.704751",
    data_expiracao: "2026-12-06T12:28:05.782308",
    data_modificacao: "2026-11-30T12:28:12.653648",
    endereco_entrega: {
      bairro: "Bonsucesso",
      cep: "21041040",
      cidade: "Rio de Janeiro",
      complemento: null,
      cpf: "14093771723",
      endereco: "Avenida Nova York",
      estado: "RJ",
      nome: "Ana Souza",
      numero: "1",
    },
    envios: [
      {
        forma_envio: { code: "PAC", id: 141909, nome: "Enviali", tipo: "PAC " },
        id: 69291055,
        objeto: null,
        prazo: 7,
        valor: "21.38",
      },
    ],
    itens: [
      { nome: "Casaco infantil", sku: "casaco-azul-m", quantidade: "1.00", preco_venda: "11.10", preco_subtotal: "11.10" },
    ],
    pagamentos: [
      {
        bandeira: "Mastercard",
        forma_pagamento: { codigo: "pagsegurov2", id: 24, nome: "PagSeguro V2" },
        pagamento_tipo: "creditCard",
        parcelamento: { numero_parcelas: 1, valor_parcela: 32.48 },
        valor: "32.48",
        valor_pago: "32.48",
      },
    ],
    situacao: STATUS.pedido_pago,
    valor_desconto: "0.00",
    valor_envio: "21.38",
    valor_subtotal: "11.10",
    valor_total: "32.48",
    ...overrides,
  };
}

const HISTORY = {
  meta: { limit: 20, offset: 0, total_count: 2 },
  objects: [
    { alterado_por: "gateway", alterado_por_nome: "PagSeguro V2", data: "2026-11-30T12:30:00", numero: 165, situacao: STATUS.pedido_pago },
    { alterado_por: "usuario", alterado_por_nome: "Loja", data: "2026-11-30T12:28:06", numero: 165, situacao: STATUS.pedido_efetuado },
  ],
};

const ENVIALI_TRACKING = {
  postage: {
    status: "posted",
    date_time: "2026-12-01T10:00:00.000Z",
    service_name: "SEDEX",
    tracking_code: "AD401199439BR",
    tracking_status: "transit",
    tracking_history: [
      { timestamp: "2026-12-01T18:22:58.000Z", description: "Objeto postado", location: "SAO PAULO - SP", status: "transit" },
      { timestamp: "2026-12-02T06:03:23.000Z", description: "Objeto em transferência - por favor aguarde", location: "SAO PAULO - SP", status: "transit" },
    ],
  },
  recipient: { name: "Ana Souza", address: { street: "Avenida Nova York" } },
};

/** Routes for one order: detail, history, Enviali tracking, status change. */
function orderRoutes(o, { history = HISTORY, tracking = ENVIALI_TRACKING, onStatus } = {}) {
  return [
    { method: "GET", path: `/v1/pedido/${o.numero}`, reply: () => o },
    { method: "GET", path: "/v1/situacao_historico/search", reply: () => history },
    {
      method: "GET",
      path: /^\/enviali\/v2\/postage\/tracking\//,
      reply: () => (tracking ? tracking : { status: 404, body: { message: "not found" } }),
    },
    {
      method: "PUT",
      path: `/v1/situacao/pedido/${o.numero}`,
      reply: (ctx) => {
        if (onStatus) onStatus(ctx);
        return { ...STATUS[ctx.body.codigo], pedido: `/api/v1/pedido/${o.numero}` };
      },
    },
  ];
}

module.exports = { STATUS, order, HISTORY, ENVIALI_TRACKING, orderRoutes };
