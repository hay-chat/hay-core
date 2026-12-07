/**
 * The RD Station CRM tools against a stubbed CRM API v1.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, verified, NOBODY } = require("./harness");
const { registerCrmTools } = require("../tools/crm");
const crm = require("../lib/crm");
const { crmContact, crmDeal, STAGES, PIPELINES, ME } = require("./fixtures");

const V1 = "/api/v1";
const noContacts = { path: `${V1}/contacts`, reply: () => ({ contacts: [], total: 0 }) };
const anaContact = (overrides) => ({
  path: `${V1}/contacts`,
  reply: () => ({ contacts: [crmContact(overrides)], total: 1 }),
});
const stages = { path: `${V1}/deal_stages`, reply: () => STAGES };
const me = { path: `${V1}/users/me`, reply: () => ME };

let server;
beforeEach(() => {
  process.env.RD_CRM_API_TOKEN = "crm-token";
  delete process.env.RD_CRM_PIPELINE;
  crm.resetCache();
  server = createFakeServer();
  registerCrmTools(server);
});

const error = (res) => JSON.parse(res.text);
const writes = (calls) => calls.filter((c) => c.method !== "GET");

describe("rdstation_crm_create_deal", () => {
  it("opens a deal with a new contact in the first stage of the default pipeline", async () => {
    const { calls } = mockFetch([
      noContacts,
      stages,
      me,
      {
        method: "POST",
        path: `${V1}/deals`,
        reply: ({ body }) => crmDeal({ id: "d9", _id: "d9", name: body.deal.name, deal_stage: undefined, user: undefined }),
      },
      { method: "POST", path: `${V1}/activities`, reply: () => ({ _id: "a1" }) },
    ]);
    const res = await server.call(
      "rdstation_crm_create_deal",
      { email: "ana@example.com", phone: "11987654321", name: "Ana Souza", note: "Quer o plano Pro para 20 usuários." },
    );

    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.method === "POST" && c.path === `${V1}/deals`);
    expect(post.query.get("token")).toBe("crm-token");
    expect(post.body).toEqual({
      deal: { name: "Ana Souza", deal_stage_id: "s1" },
      contacts: [
        {
          name: "Ana Souza",
          emails: [{ email: "ana@example.com" }],
          phones: [{ phone: "+5511987654321", type: "cellphone" }],
        },
      ],
    });
    const note = calls.find((c) => c.path === `${V1}/activities`);
    expect(note.body).toEqual({ activity: { deal_id: "d9", text: "Quer o plano Pro para 20 usuários.", user_id: "u1" } });
    expect(res.data).toMatchObject({ created: true, contact: "created", deal: { id: "d9", stage: "Sem contato" } });
    expect(res.data.summary).toBe(
      'Opened the deal "Ana Souza" in RD Station CRM (Funil de Vendas, stage Sem contato) with a new contact.',
    );
    expect(writes(calls).map((c) => c.path)).toEqual([`${V1}/deals`, `${V1}/activities`]);
  });

  it("links the deal to the existing contact by writing back its full record plus the deal", async () => {
    const full = {
      _id: "c1",
      id: "c1",
      name: "Ana Souza",
      title: "Gerente",
      notes: null,
      birthday: { day: 3, month: 4, year: 1990 },
      facebook: null,
      linkedin: "ana-souza",
      skype: null,
      contact_custom_fields: [{ _id: "x1", custom_field_id: "cf1", value: "Pro", created_at: null }],
      deal_ids: ["d0", "d1"],
      emails: [{ _id: "e1", email: "ana@example.com", created_at: null }],
      phones: [{ _id: "p1", phone: "11987654321", type: "cellphone" }],
      legal_bases: [{ category: "communications", status: "granted", type: "consent" }],
      organization: { _id: "o1", name: "Loja da Ana" },
      organization_id: "o1",
    };
    const { calls } = mockFetch([
      anaContact(),
      stages,
      { path: `${V1}/contacts/c1`, reply: () => full },
      { method: "POST", path: `${V1}/deals`, reply: () => crmDeal({ id: "d9", _id: "d9", name: "Plano Enterprise" }) },
      { method: "PUT", path: `${V1}/contacts/c1`, reply: ({ body }) => crmContact(body.contact) },
    ]);
    const res = await server.call("rdstation_crm_create_deal", {
      email: "ana@example.com",
      deal_name: "Plano Enterprise",
      stage: "proposta",
    });
    expect(res.isError).toBe(false);
    const post = calls.find((c) => c.method === "POST");
    expect(post.body).toEqual({ deal: { name: "Plano Enterprise", deal_stage_id: "s2" } });
    const put = calls.find((c) => c.method === "PUT");
    // Nothing the contact had is left out of the PUT, whatever its merge semantics.
    expect(put.body).toEqual({
      contact: {
        name: "Ana Souza",
        title: "Gerente",
        linkedin: "ana-souza",
        birthday: { day: 3, month: 4, year: 1990 },
        organization_id: "o1",
        emails: [{ email: "ana@example.com" }],
        phones: [{ phone: "11987654321", type: "cellphone" }],
        contact_custom_fields: [{ custom_field_id: "cf1", value: "Pro" }],
        legal_bases: [{ category: "communications", type: "consent", status: "granted" }],
        deal_ids: ["d0", "d1", "d9"],
      },
    });
    expect(res.data.contact).toBe("existing");
    expect(res.data.warnings).toBeUndefined();
  });

  it("returns the open deal with the same name instead of creating a duplicate", async () => {
    const { calls } = mockFetch([anaContact(), stages]);
    const res = await server.call("rdstation_crm_create_deal", { email: "ana@example.com", deal_name: "plano pro" });
    expect(res.data).toMatchObject({ created: false, dealId: "d1", dealName: "Plano Pro" });
    expect(writes(calls)).toEqual([]);
  });

  it("gives an unverified caller no deal id and the same answer whether a deal existed", async () => {
    const { calls } = mockFetch([anaContact(), stages]);
    const dup = await server.call(
      "rdstation_crm_create_deal",
      { email: "ana@example.com", deal_name: "Plano Pro" },
      NOBODY,
    );
    expect(writes(calls)).toEqual([]);
    expect(dup.text).not.toMatch(/d1|Plano Pro/);
    mockFetch([
      anaContact(),
      stages,
      { path: `${V1}/contacts/c1`, reply: () => crmContact() },
      { method: "POST", path: `${V1}/deals`, reply: () => crmDeal({ id: "d9", _id: "d9", name: "Novo" }) },
      { method: "PUT", path: `${V1}/contacts/c1`, reply: () => crmContact() },
    ]);
    const fresh = await server.call(
      "rdstation_crm_create_deal",
      { email: "ana@example.com", deal_name: "Novo" },
      NOBODY,
    );
    expect(fresh.text).toBe(dup.text);
    expect(fresh.text).not.toMatch(/d9/);
  });

  it("marks an unverified caller's note and ignores the stage they name", async () => {
    const { calls } = mockFetch([
      noContacts,
      stages,
      me,
      { method: "POST", path: `${V1}/deals`, reply: () => crmDeal({ id: "d9", _id: "d9" }) },
      { method: "POST", path: `${V1}/activities`, reply: () => ({ _id: "a1" }) },
    ]);
    await server.call(
      "rdstation_crm_create_deal",
      { email: "ana@example.com", name: "Ana", note: "Quer desconto.", stage: STAGES.deal_stages?.at(-1)?.name ?? "x" },
      NOBODY,
    );
    const post = calls.find((c) => c.method === "POST" && c.path === `${V1}/deals`);
    expect(post.body.deal.deal_stage_id).toBe("s1");
    const note = calls.find((c) => c.path === `${V1}/activities`);
    expect(note.body.activity.text).toMatch(/^\[Unverified chat input: identity not verified/);
    expect(note.body.activity.text).toContain("Quer desconto.");
  });

  it("uses the configured pipeline by name, starting at its lowest-order stage", async () => {
    process.env.RD_CRM_PIPELINE = "leads do chat";
    const { calls } = mockFetch([
      noContacts,
      { path: `${V1}/deal_pipelines`, reply: () => PIPELINES },
      { method: "POST", path: `${V1}/deals`, reply: () => crmDeal({ id: "d9" }) },
    ]);
    const res = await server.call("rdstation_crm_create_deal", { phone: "+55 11 98765-4321" });
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.method === "POST").body.deal).toEqual({
      name: "+5511987654321",
      deal_stage_id: "s8",
    });
    expect(res.data.summary).toMatch(/\(Leads do chat, stage Novo\)/);
  });

  it("refuses an unknown stage or pipeline with the options, creating nothing", async () => {
    const { calls } = mockFetch([noContacts, stages, { path: `${V1}/deal_pipelines`, reply: () => PIPELINES }]);
    const badStage = await server.call("rdstation_crm_create_deal", { email: "ana@example.com", stage: "ganho" });
    expect(error(badStage).code).toBe("BAD_INPUT");
    expect(error(badStage).message).toMatch(/Options: Sem contato, Proposta enviada\./);

    const badPipeline = await server.call("rdstation_crm_create_deal", { email: "ana@example.com", pipeline: "Pós-venda" });
    expect(error(badPipeline).code).toBe("BAD_INPUT");
    expect(writes(calls)).toEqual([]);
  });

  it("reports OUTCOME_UNKNOWN when the CRM fails while creating, without retrying", async () => {
    const { calls } = mockFetch([
      noContacts,
      stages,
      { method: "POST", path: `${V1}/deals`, reply: () => ({ status: 500, body: {} }) },
    ]);
    const res = await server.call("rdstation_crm_create_deal", { email: "ana@example.com" });
    expect(error(res).code).toBe("OUTCOME_UNKNOWN");
    expect(writes(calls)).toHaveLength(1);
  });

  it("keeps the deal when linking the contact fails, and says so", async () => {
    mockFetch([
      anaContact(),
      stages,
      { method: "POST", path: `${V1}/deals`, reply: () => crmDeal({ id: "d9", name: "Novo" }) },
      { path: `${V1}/contacts/c1`, reply: () => crmContact() },
      { method: "PUT", path: `${V1}/contacts/c1`, reply: () => ({ status: 422, body: { errors: { emails: ["inválido"] } } }) },
    ]);
    const res = await server.call("rdstation_crm_create_deal", { email: "ana@example.com", deal_name: "Novo" });
    expect(res.data.created).toBe(true);
    expect(res.data.warnings[0]).toMatch(/not linked to the contact/);
  });

  it("maps a rejected token to AUTH_FAILED and never leaks it in the error", async () => {
    mockFetch([{ path: `${V1}/contacts`, reply: () => ({ status: 401, body: { error: "Unauthorized" } }) }, stages]);
    const res = await server.call("rdstation_crm_create_deal", { email: "ana@example.com" });
    expect(error(res).code).toBe("AUTH_FAILED");
    expect(res.text).not.toMatch(/crm-token/);
  });
});

describe("rdstation_crm_add_note", () => {
  it("adds the note to the customer's one open deal", async () => {
    const { calls } = mockFetch([
      anaContact(),
      { path: `${V1}/deals/d1`, reply: () => crmDeal() },
      me,
      { method: "POST", path: `${V1}/activities`, reply: () => ({ _id: "a1" }) },
    ]);
    const res = await server.call(
      "rdstation_crm_add_note",
      { email: "ana@example.com", text: "Pediu desconto à vista." },
      verified({ email: "ana@example.com" }),
    );
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.method === "POST").body).toEqual({
      activity: { deal_id: "d1", text: "Pediu desconto à vista.", user_id: "u1" },
    });
    expect(res.data.summary).toBe('Added the note to "Plano Pro" in RD Station CRM.');
  });

  it("refuses a deal id from an unverified caller before any request", async () => {
    const { calls } = mockFetch([{ path: `${V1}/deals/d1`, reply: () => crmDeal() }]);
    const res = await server.call("rdstation_crm_add_note", { deal_id: "d1", text: "Ligar amanhã." }, NOBODY);
    expect(error(res).code).toBe("PRECONDITION");
    expect(calls).toEqual([]);
  });

  it("takes a deal id from the verified customer only when it is their deal", async () => {
    const routes = (email) => [
      { path: `${V1}/deals/d1`, reply: () => crmDeal() },
      { path: `${V1}/deals/d1/contacts`, reply: () => ({ contacts: [crmContact({ emails: [{ email }] })] }) },
      me,
      { method: "POST", path: `${V1}/activities`, reply: () => ({}) },
    ];
    let { calls } = mockFetch(routes("bo@example.com"));
    const other = await server.call(
      "rdstation_crm_add_note",
      { deal_id: "d1", text: "x" },
      verified({ email: "ana@example.com" }),
    );
    expect(error(other).code).toBe("PRECONDITION");
    expect(writes(calls)).toEqual([]);
    ({ calls } = mockFetch(routes("ana@example.com")));
    const own = await server.call(
      "rdstation_crm_add_note",
      { deal_id: "d1", text: "x" },
      verified({ email: "ana@example.com" }),
    );
    expect(own.data).toMatchObject({ dealId: "d1" });
    expect(writes(calls)).toHaveLength(1);
  });

  it("gives an unverified caller one refusal whatever the CRM holds, writing nothing", async () => {
    // Several open deals, one open deal, a closed deal, no contact: no request is made at all.
    for (const contacts of [
      [crmContact({ deals: [{ id: "d1", name: "A", win: "" }, { id: "d2", name: "B", win: "" }] })],
      [crmContact()],
      [crmContact({ deals: [{ id: "d0", name: "Old", win: true }] })],
      [],
    ]) {
      const { calls } = mockFetch([
        { path: `${V1}/contacts`, reply: () => ({ contacts, total: contacts.length }) },
        { path: `${V1}/deals/d1`, reply: () => crmDeal() },
        me,
        { method: "POST", path: `${V1}/activities`, reply: () => ({}) },
        { method: "POST", path: `${V1}/tasks`, reply: () => ({}) },
      ]);
      const note = await server.call("rdstation_crm_add_note", { email: "ana@example.com", text: "x" }, NOBODY);
      const task = await server.call("rdstation_crm_create_task", { email: "ana@example.com", subject: "x" }, NOBODY);
      for (const res of [note, task]) {
        expect(error(res).code).toBe("PRECONDITION");
        expect(error(res).message).toMatch(/rdstation_crm_create_deal/);
        expect(res.text).not.toMatch(/d0|d1|d2|Plano|NOT_FOUND/);
      }
      expect(note.text).toBe(task.text);
      expect(calls).toEqual([]);
    }
  });

  it("gives a verified customer the same refusal for someone else's email, whether or not it exists", async () => {
    const answers = [];
    for (const contacts of [[crmContact()], []]) {
      const { calls } = mockFetch([
        { path: `${V1}/contacts`, reply: () => ({ contacts, total: contacts.length }) },
        { path: `${V1}/deals/d1`, reply: () => crmDeal() },
        me,
        { method: "POST", path: `${V1}/activities`, reply: () => ({}) },
      ]);
      const res = await server.call(
        "rdstation_crm_add_note",
        { email: "ana@example.com", text: "x" },
        verified({ email: "bo@example.com" }),
      );
      expect(error(res).code).toBe("PRECONDITION");
      expect(writes(calls)).toEqual([]);
      answers.push(res.text);
    }
    expect(answers[0]).toBe(answers[1]);
  });

  it("gives a verified customer the same refusal for an unknown deal id as for someone else's", async () => {
    mockFetch([
      { path: `${V1}/deals/nope`, reply: () => ({ status: 404, body: {} }) },
      { path: `${V1}/deals/d1`, reply: () => crmDeal() },
      { path: `${V1}/deals/d1/contacts`, reply: () => ({ contacts: [crmContact({ emails: [{ email: "bo@example.com" }] })] }) },
    ]);
    const who = verified({ email: "ana@example.com" });
    const unknown = await server.call("rdstation_crm_add_note", { deal_id: "nope", text: "x" }, who);
    const other = await server.call("rdstation_crm_add_note", { deal_id: "d1", text: "x" }, who);
    expect(error(unknown).code).toBe("PRECONDITION");
    expect(unknown.text).toBe(other.text);
  });

  it("tells the verified customer when they have no CRM contact of their own", async () => {
    mockFetch([noContacts]);
    const res = await server.call(
      "rdstation_crm_add_note",
      { email: "ana@example.com", text: "x" },
      verified({ email: "ana@example.com" }),
    );
    expect(error(res).code).toBe("NOT_FOUND");
  });

  it("asks which deal when the customer has several open ones", async () => {
    const { calls } = mockFetch([
      anaContact({ deals: [{ id: "d1", name: "A", win: "" }, { id: "d2", name: "B", win: "" }] }),
    ]);
    const res = await server.call("rdstation_crm_add_note", { email: "ana@example.com", text: "x" });
    expect(error(res)).toMatchObject({
      code: "BAD_INPUT",
      details: { deals: [{ id: "d1", name: "A" }, { id: "d2", name: "B" }] },
    });
    expect(writes(calls)).toEqual([]);
  });

  it("answers NOT_FOUND for an unknown deal or a customer without an open deal", async () => {
    mockFetch([
      { path: `${V1}/deals/nope`, reply: () => ({ status: 404, body: {} }) },
      anaContact({ deals: [{ id: "d0", name: "Old", win: true }] }),
    ]);
    expect(error(await server.call("rdstation_crm_add_note", { deal_id: "nope", text: "x" })).code).toBe("NOT_FOUND");
    const res = await server.call("rdstation_crm_add_note", { email: "ana@example.com", text: "x" });
    expect(error(res).code).toBe("NOT_FOUND");
    expect(error(res).message).toMatch(/rdstation_crm_create_deal/);
  });

  it("refuses an empty note before any request", async () => {
    const { calls } = mockFetch([]);
    expect(error(await server.call("rdstation_crm_add_note", { deal_id: "d1", text: "  " })).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });
});

describe("rdstation_crm_create_task", () => {
  it("creates the task on the deal, assigned to the deal's owner", async () => {
    const { calls } = mockFetch([
      { path: `${V1}/deals/d1`, reply: () => crmDeal() },
      { method: "POST", path: `${V1}/tasks`, reply: ({ body }) => ({ _id: "t1", id: "t1", ...body.task }) },
    ]);
    const res = await server.call("rdstation_crm_create_task", {
      deal_id: "d1",
      subject: "Ligar para Ana",
      type: "Ligação",
      date: "15/12/2026",
      time: "14h30",
      notes: "Prefere à tarde.",
    });
    expect(res.isError).toBe(false);
    expect(calls.find((c) => c.method === "POST").body).toEqual({
      task: {
        deal_id: "d1",
        subject: "Ligar para Ana",
        type: "call",
        date: "2026-12-15",
        hour: "14:30",
        notes: "Prefere à tarde.",
        done: false,
        user_ids: ["u2"],
      },
    });
    expect(res.data).toMatchObject({ taskId: "t1", due: "2026-12-15 14:30 (America/Sao_Paulo)" });
    expect(res.data.summary).toBe(
      'Created the call task "Ligar para Ana" on "Plano Pro" for 2026-12-15 at 14:30, assigned to Bruno Vendas.',
    );
  });

  it("defaults to a task tomorrow at 09:00 for the token's user when the deal has no owner", async () => {
    const { calls } = mockFetch([
      anaContact(),
      { path: `${V1}/deals/d1`, reply: () => crmDeal({ user: undefined }) },
      me,
      { method: "POST", path: `${V1}/tasks`, reply: () => ({ id: "t2" }) },
    ]);
    const res = await server.call("rdstation_crm_create_task", { phone: "11987654321", subject: "Enviar proposta" });
    const task = calls.find((c) => c.method === "POST").body.task;
    expect(task).toMatchObject({ type: "task", hour: "09:00", user_ids: ["u1"] });
    expect(task.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.isError).toBe(false);
  });

  it("refuses an unreadable date before writing", async () => {
    const { calls } = mockFetch([]);
    const res = await server.call("rdstation_crm_create_task", { deal_id: "d1", subject: "x", date: "next-ish" });
    expect(error(res).code).toBe("BAD_INPUT");
    expect(calls).toEqual([]);
  });

  it("relays the CRM's validation errors", async () => {
    mockFetch([
      { path: `${V1}/deals/d1`, reply: () => crmDeal() },
      {
        method: "POST",
        path: `${V1}/tasks`,
        reply: () => ({ status: 422, body: { errors: { base: ["A tarefa deve pertencer a exatamente uma negociação ou lead."] } } }),
      },
    ]);
    const res = await server.call("rdstation_crm_create_task", { deal_id: "d1", subject: "x" });
    expect(error(res)).toMatchObject({
      code: "BAD_INPUT",
      message: "RD Station CRM refused: A tarefa deve pertencer a exatamente uma negociação ou lead.",
    });
  });

  it("retries a rate-limited read and reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([{ path: `${V1}/deals/d1`, reply: () => ({ status: 429, body: {} }) }]);
    const res = await server.call("rdstation_crm_create_task", { deal_id: "d1", subject: "x" });
    expect(error(res)).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(error(res).message).toMatch(/120 per minute/);
    expect(calls).toHaveLength(3);
  }, 10000);
});
