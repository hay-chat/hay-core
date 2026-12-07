/**
 * Contact tools: look a customer up, update their details, leave a note.
 *
 * Endpoints:
 *   GET  /contacts?email=, GET /contacts/{id} (sideloads contactLists, fieldValues)
 *        https://developers.activecampaign.com/reference/get-contact
 *   GET  /contacts/{id}/contactTags  https://developers.activecampaign.com/reference/retrieve-contact-tags
 *   GET  /contacts/{id}/deals        https://developers.activecampaign.com/reference/retrieve-contact-deals
 *   POST /contact/sync               https://developers.activecampaign.com/reference/sync-a-contacts-data
 *   POST /notes                      https://developers.activecampaign.com/reference/create-a-note
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { acApi } = require("../lib/client");
const { handle, text, matchByName, formatCents } = require("../lib/format");
const { contactEmailFor, isStaff } = require("../lib/identity");
const ac = require("../lib/activecampaign");

const EMAIL_ARG = z
  .string()
  .optional()
  .describe(
    "The customer's email, e.g. ana@example.com. Optional for a verified customer (their own " +
      "email is used); required in the dashboard playground.",
  );

const MAX_FIELDS = 30;

/** The trimmed view of a deal a reply needs, with pipeline and stage names. */
function dealView(deal, pipelines) {
  const pipeline = pipelines.find((p) => p.id === String(deal.group));
  const stage = pipeline?.stages.find((s) => s.id === String(deal.stage));
  return {
    id: String(deal.id),
    title: deal.title,
    value: formatCents(deal.value, deal.currency),
    status: ac.DEAL_STATUS[Number(deal.status)] ?? String(deal.status),
    pipeline: pipeline?.title ?? null,
    stage: stage?.title ?? null,
  };
}

/** One of the contact's deals by id or title. Ambiguity is a question for the customer. */
function pickDeal(deals, query) {
  const { match, candidates } = matchByName(deals, query, (d) => d.title);
  if (match) return match;
  if (candidates.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `"${query}" matches several of this contact's deals: ${candidates.map((d) => d.title).join(", ")}. Ask which one.`,
      { details: { matches: candidates.map((d) => ({ id: String(d.id), title: d.title })) } },
    );
  }
  throw toolError(
    "NOT_FOUND",
    `This contact has no deal called "${query}".` +
      (deals.length
        ? ` Their deals: ${deals.map((d) => d.title).join(", ")}.`
        : " They have no deals."),
  );
}

async function getContact({ email }, extra) {
  const address = contactEmailFor(extra, email);
  const found = await ac.findContactByEmail(address);
  if (!found) {
    return {
      found: false,
      email: address,
      summary: `${address} is not a contact in ActiveCampaign.`,
      next: "To add them (e.g. they want the newsletter), use activecampaign_subscribe_to_list or activecampaign_update_contact.",
    };
  }
  const id = String(found.id);
  const [detail, tagLinks, deals, lists, fields, pipelines] = await Promise.all([
    acApi("GET", `/contacts/${encodeURIComponent(id)}`),
    acApi("GET", `/contacts/${encodeURIComponent(id)}/contactTags`),
    ac.contactDeals(id),
    ac.getLists(),
    ac.getFields(),
    ac.getPipelines(),
  ]);
  const contact = detail?.contact ?? found;
  const tagIds = (tagLinks?.contactTags ?? []).map((ct) => String(ct.tag));
  const names = await ac.tagNames(tagIds);

  const memberships = (detail?.contactLists ?? []).map((cl) => ({
    list: lists.find((l) => String(l.id) === String(cl.list))?.name ?? `List ${cl.list}`,
    status: ac.LIST_STATUS[Number(cl.status)] ?? String(cl.status),
  }));
  // Custom fields are the team's own data (lead score, plan, flags…): staff only.
  const customFields = (isStaff(extra) ? (detail?.fieldValues ?? []) : [])
    .filter((fv) => text(fv.value) !== undefined)
    .slice(0, MAX_FIELDS)
    .map((fv) => ({
      field: fields.find((f) => String(f.id) === String(fv.field))?.title ?? `Field ${fv.field}`,
      value: fv.value,
    }));
  const tags = tagIds.map((tid) => names.get(tid)).filter(Boolean);
  const dealList = deals.map((d) => dealView(d, pipelines));

  const name = [contact.firstName, contact.lastName].filter(Boolean).join(" ");
  const subscribed = memberships.filter((m) => m.status === "subscribed").map((m) => m.list);
  const openDeals = dealList.filter((d) => d.status === "open");
  return {
    found: true,
    contact: {
      id,
      email: contact.email,
      name: name || null,
      firstName: contact.firstName || null,
      lastName: contact.lastName || null,
      phone: contact.phone || null,
      createdAt: contact.cdate ?? null,
    },
    lists: memberships,
    tags,
    customFields: isStaff(extra) ? customFields : undefined,
    deals: dealList,
    summary:
      `${name || contact.email} is in ActiveCampaign. ` +
      (subscribed.length
        ? `Subscribed to: ${subscribed.join(", ")}. `
        : "Not subscribed to any list. ") +
      (tags.length ? `Tags: ${tags.join(", ")}. ` : "") +
      (openDeals.length
        ? `Open deals: ${openDeals.map((d) => `${d.title} (${d.stage ?? "no stage"})`).join(", ")}.`
        : ""),
  };
}

async function updateContact({ email, first_name, last_name, phone, custom_fields }, extra) {
  const address = contactEmailFor(extra, email);
  const contact = { email: address };
  if (text(first_name) !== undefined) contact.firstName = text(first_name);
  if (text(last_name) !== undefined) contact.lastName = text(last_name);
  if (text(phone) !== undefined) contact.phone = text(phone);

  const titles = [];
  const fieldValues = [];
  for (const [key, value] of Object.entries(custom_fields ?? {})) {
    const field = await ac.resolveField(key);
    fieldValues.push({ field: String(field.id), value });
    titles.push(field.title);
  }
  if (fieldValues.length) contact.fieldValues = fieldValues;

  if (Object.keys(contact).length === 1) {
    throw toolError(
      "BAD_INPUT",
      "Nothing to change. Pass the new first_name, last_name, phone or custom_fields.",
    );
  }

  const { contact: saved, created } = await ac.syncContact(contact);
  const changed = [
    contact.firstName !== undefined && "first name",
    contact.lastName !== undefined && "last name",
    contact.phone !== undefined && "phone",
    ...titles,
  ].filter(Boolean);
  return {
    contactId: saved?.id ? String(saved.id) : null,
    created,
    updated: changed,
    summary: created
      ? `Added ${address} to ActiveCampaign with ${changed.join(", ")}.`
      : `Updated ${changed.join(", ")} for ${address} in ActiveCampaign.`,
  };
}

async function addNote({ email, note, deal }, extra) {
  const address = contactEmailFor(extra, email);
  const body = text(note);
  if (!body)
    throw toolError("BAD_INPUT", "The note is empty. Write what happened in the conversation.");
  const contact = await ac.requireContact(address);
  let target = { reltype: "Subscriber", relid: Number(contact.id), label: `contact ${address}` };
  if (text(deal)) {
    const chosen = pickDeal(await ac.contactDeals(contact.id), deal);
    target = { reltype: "Deal", relid: Number(chosen.id), label: `deal "${chosen.title}"` };
  }
  const res = await acApi("POST", "/notes", {
    body: { note: { note: body, reltype: target.reltype, relid: target.relid } },
  });
  return {
    noteId: res?.note?.id ? String(res.note.id) : null,
    summary: `Added a note to the ${target.label} in ActiveCampaign.`,
  };
}

function registerContactTools(server) {
  server.tool(
    "activecampaign_get_contact",
    "Find the customer's ActiveCampaign contact by email and show what a reply needs: name, " +
      "phone, the lists they are subscribed or unsubscribed from, their tags, filled-in custom " +
      "fields (staff only) and their deals (value, pipeline, stage, open/won/lost). Use it before answering " +
      "'am I subscribed?', 'what do you have on me?' or before changing anything. Reports " +
      "found:false when the email is not a contact.",
    { email: EMAIL_ARG },
    handle(getContact),
  );

  server.tool(
    "activecampaign_update_contact",
    "Create or update the customer's contact (matched by email): first/last name, phone and " +
      "custom fields. Only what you pass changes. Custom fields are named by their title or " +
      'personalisation tag as shown in ActiveCampaign, e.g. {"Company": "Acme", "BIRTHDAY": ' +
      '"1990-04-02"}. Creates the contact when the email is new. To change list subscriptions ' +
      "use activecampaign_subscribe_to_list / activecampaign_unsubscribe.",
    {
      email: EMAIL_ARG,
      first_name: z.string().optional().describe("New first name, e.g. Ana."),
      last_name: z.string().optional().describe("New last name, e.g. Souza."),
      phone: z
        .string()
        .optional()
        .describe("New phone, as the customer wrote it, e.g. +55 11 91234-5678."),
      custom_fields: z
        .record(
          z.string(),
          z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]),
        )
        .optional()
        .describe(
          'Custom field values keyed by field title or personalisation tag, e.g. {"Company": "Acme"}. ' +
            "Checkbox/listbox fields take an array of option values. null clears a field.",
        ),
    },
    handle(updateContact),
  );

  server.tool(
    "activecampaign_add_note",
    "Leave a note on the customer's contact (or on one of their deals) so the team sees what " +
      "happened in the conversation, e.g. 'Asked for a quote for 20 seats; prefers annual " +
      "billing.' The contact must already exist.",
    {
      email: EMAIL_ARG,
      note: z.string().describe("The note text, plain language, a few sentences at most."),
      deal: z
        .string()
        .optional()
        .describe(
          "Optional: title or id of one of the customer's deals to attach the note to instead.",
        ),
    },
    handle(addNote),
  );
}

module.exports = { registerContactTools, dealView, pickDeal };
