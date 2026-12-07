/**
 * Response bodies shaped like the examples in RD Station's API reference.
 */

const UUID = "cdbba2a8-8ccd-4228-9617-6b0257b32077";

function mktContact(overrides = {}) {
  return {
    uuid: UUID,
    name: "Ana Souza",
    email: "ana@example.com",
    phone: "+5511987654321",
    job_title: "Gerente",
    bio: "Internal note the customer should not see",
    city: "Florianópolis",
    state: "SC",
    country: "Brasil",
    tags: ["cliente", "newsletter"],
    cf_plano: "Pro",
    cf_vazio: "",
    legal_bases: [{ category: "communications", type: "consent", status: "granted" }],
    links: [{ rel: "SELF", href: "https://api.rd.services/platform/contacts/x" }],
    ...overrides,
  };
}

const FIELDS = {
  fields: [
    { uuid: "f1", api_identifier: "name", custom_field: false, name: { default: "nome" }, label: { default: "Nome" } },
    {
      uuid: "f2",
      api_identifier: "cf_plano",
      custom_field: true,
      name: { default: "plano" },
      label: { default: "Plano de interesse", "pt-BR": "Plano de interesse" },
    },
    {
      uuid: "f3",
      api_identifier: "cf_origem",
      custom_field: true,
      name: { default: "origem" },
      label: { default: "Origem" },
    },
  ],
};

const FUNNEL = {
  lifecycle_stage: "Qualified Lead",
  opportunity: true,
  contact_owner_email: "vendas@loja.com.br",
  fit: 0,
  interest: 10,
};

const EVENTS = [
  {
    event_type: "CONVERSION",
    event_family: "CDP",
    event_identifier: "landing-page-pro",
    event_timestamp: "2026-11-30T12:00:00.000Z",
    payload: { name: "Ana Souza", email: "ana@example.com" },
  },
];

function crmContact(overrides = {}) {
  return {
    _id: "c1",
    id: "c1",
    name: "Ana Souza",
    title: "Gerente",
    emails: [{ _id: "e1", email: "ana@example.com" }],
    phones: [{ phone: "11987654321", type: "cellphone", whatsapp: true }],
    organization_id: "o1",
    deals: [
      { _id: "d0", id: "d0", name: "Plano Basic", win: true, closed_at: "2025-01-10T10:00:00-03:00" },
      { _id: "d1", id: "d1", name: "Plano Pro", win: "", closed_at: "" },
    ],
    ...overrides,
  };
}

function crmDeal(overrides = {}) {
  return {
    _id: "d1",
    id: "d1",
    name: "Plano Pro",
    win: "",
    hold: "",
    closed_at: "",
    amount_total: 1200,
    created_at: "2026-11-01T10:00:00.000-03:00",
    deal_pipeline: { id: "p1", name: "Funil de Vendas" },
    deal_stage: { _id: "s2", id: "s2", name: "Proposta enviada", nickname: "PE" },
    user: { _id: "u2", id: "u2", name: "Bruno Vendas" },
    ...overrides,
  };
}

const STAGES = {
  deal_stages: [
    { _id: "s2", id: "s2", name: "Proposta enviada", nickname: "PE", order: 2, deal_pipeline: { id: "p1", name: "Funil de Vendas" } },
    { _id: "s1", id: "s1", name: "Sem contato", nickname: "SC", order: 1, deal_pipeline: { id: "p1", name: "Funil de Vendas" } },
  ],
  total: 2,
};

const PIPELINES = [
  { id: "p1", name: "Funil de Vendas", order: 1, deal_stages: STAGES.deal_stages },
  {
    id: "p2",
    name: "Leads do chat",
    order: 2,
    deal_stages: [
      { _id: "s9", id: "s9", name: "Qualificar", nickname: "QL", order: 1 },
      { _id: "s8", id: "s8", name: "Novo", nickname: "NV", order: 0 },
    ],
  },
];

const ME = { _id: "u1", id: "u1", name: "Hay Bot", email: "bot@loja.com.br", role: "user" };

module.exports = { UUID, mktContact, FIELDS, FUNNEL, EVENTS, crmContact, crmDeal, STAGES, PIPELINES, ME };
