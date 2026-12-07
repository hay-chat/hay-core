/**
 * RD Station Marketing tools: capture a lead, keep a contact's fields and tags.
 *
 *   rdstation_record_conversion  POST /platform/events?event_type=conversion
 *   rdstation_save_contact       PATCH /platform/contacts/{email|phone}
 *   rdstation_tag_contact        POST …/tag (add) or GET + PATCH tags (remove)
 *
 * https://developers.rdstation.com/reference/evento-de-conversão-padrão
 * https://developers.rdstation.com/reference/patch_platform-contacts-identifier-value
 * https://developers.rdstation.com/reference/post_platform-contacts-identifier-value-tag
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact } = require("../lib/format");
const { ownContactKeys, callerIdentity, isVerifiedOwner } = require("../lib/access");
const { contactKeys, parseTags, fold } = require("../lib/input");
const marketing = require("../lib/marketing");

const DEFAULT_CONVERSION = "hay-chat";

const emailArg = z.string().optional().describe("Customer's email, e.g. ana@example.com.");
const phoneArg = z
  .string()
  .optional()
  .describe("Customer's phone with area code, e.g. +55 11 98765-4321 or 11987654321.");
const tagsArg = (what) =>
  z
    .union([z.array(z.string()), z.string()])
    .optional()
    .describe(`${what} One tag per item, or comma-separated, e.g. ["chat", "interesse-plano-pro"].`);
const customFieldsArg = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
  .optional()
  .describe(
    'Custom fields by label or identifier, e.g. { "Plano de interesse": "Pro" } or { "cf_origem": "chat" }. ' +
      "Unknown fields are refused with the list of this account's custom fields.",
  );

/** Profile fields both the conversion and the contact update accept (RD Station names). */
const profileShape = {
  name: z.string().optional().describe("Customer's full name."),
  job_title: z.string().optional().describe("Job title, e.g. Gerente de compras."),
  city: z.string().optional().describe("City, e.g. Florianópolis."),
  state: z.string().optional().describe("State, e.g. SC."),
  country: z.string().optional().describe("Country, e.g. Brasil."),
  website: z.string().optional().describe("Customer's website."),
};

const profileOf = (args) =>
  compact({
    name: args.name?.trim(),
    job_title: args.job_title?.trim(),
    city: args.city?.trim(),
    state: args.state?.trim(),
    country: args.country?.trim(),
    website: args.website?.trim(),
  });

/**
 * The contact's identifier for the path (email first), and the phone as a field
 * to save when the caller typed one. RD Station refuses the identifier in the body.
 */
function identify(keys, typedPhone) {
  return keys.email
    ? { path: { email: keys.email }, extra: typedPhone && keys.phone ? { mobile_phone: keys.phone } : {} }
    : { path: { phone: keys.phone }, extra: {} };
}

function registerMarketingTools(server) {
  const conversionName = () =>
    (process.env.RD_CONVERSION_IDENTIFIER || "").trim() || DEFAULT_CONVERSION;

  server.tool(
    "rdstation_record_conversion",
    "Record a conversion in RD Station Marketing for a customer: capture a lead from the chat " +
      "or log that they talked to support. Creates the contact if new, with what the customer " +
      "told you (name, company, job title, city/state), and puts them in the merchant's " +
      "segmentations and automation flows. Needs their email or phone. For the verified customer " +
      "(their own email/phone) or staff it also updates an existing contact and takes tags, " +
      "custom fields and a conversion name; for anyone else only the merchant's conversion is " +
      "recorded, tags and custom fields are ignored and an existing contact's details are not " +
      `changed. The conversion is named after the plugin setting (default "${DEFAULT_CONVERSION}"). ` +
      "Set consent_to_marketing only when the verified customer explicitly agreed to receive " +
      "marketing messages; it is ignored for anyone else.",
    {
      email: emailArg,
      phone: phoneArg,
      conversion: z
        .string()
        .optional()
        .describe(
          'Conversion name in RD Station, e.g. "falou-com-suporte". Staff or the verified customer only; default: the plugin setting.',
        ),
      ...profileShape,
      company: z.string().optional().describe("Customer's company name."),
      tags: tagsArg("Tags to add to the contact (staff or the verified customer only)."),
      custom_fields: customFieldsArg,
      consent_to_marketing: z
        .boolean()
        .optional()
        .describe(
          "True only when the verified customer explicitly agreed to receive marketing communications.",
        ),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const keys = contactKeys(args);
      const owner = isVerifiedOwner(identity, keys);
      // Staff and the verified customer speak for the contact; anyone else is a
      // visitor typing an email, as on a website form.
      const trusted = owner || identity.trust === "staff";
      const ignored = [];
      const take = (name, value) => {
        if (value === undefined || trusted) return value;
        ignored.push(name);
        return undefined;
      };
      const conversion = take("conversion", args.conversion?.trim() || undefined) || conversionName();
      const customFields = await marketing.resolveCustomFields(take("custom_fields", args.custom_fields));
      const tags = parseTags(take("tags", args.tags));
      // Consent is the customer's own word, never the model's or the team's.
      const consent = args.consent_to_marketing === true && owner;
      if (args.consent_to_marketing && !owner) ignored.push("consent_to_marketing");
      // A visitor may describe a new contact, never rewrite an existing one. The
      // answer is the same either way.
      const profile = compact({ ...profileOf(args), company_name: args.company?.trim() });
      const keepProfile =
        trusted || !Object.keys(profile).length || !(await marketing.findContact(keys));
      const payload = compact({
        conversion_identifier: conversion,
        email: keys.email,
        phone: keys.phone,
        ...(keepProfile ? profile : {}),
        tags,
        ...customFields,
        legal_bases: consent
          ? [{ category: "communications", type: "consent", status: "granted" }]
          : undefined,
      });
      const res = await marketing.sendConversion(payload);
      return compact({
        recorded: true,
        conversion,
        eventUuid: res?.event_uuid,
        ignored: ignored.length ? ignored : undefined,
        note: ignored.length
          ? "The customer is not verified, so only the merchant's conversion was recorded: " +
            `${ignored.join(", ")} ignored.`
          : undefined,
        summary:
          `Recorded the "${conversion}" conversion for ${keys.email || keys.phone} in RD Station ` +
          "Marketing" +
          (tags.length ? ` with tags ${tags.join(", ")}` : "") +
          ". New contacts appear in the lead base within a few minutes.",
      });
    }),
  );

  server.tool(
    "rdstation_save_contact",
    "Update a customer's details in RD Station Marketing without recording a conversion: name, " +
      "job title, city/state, country, website, a phone number, custom fields. Creates the " +
      "contact if it does not exist. Never changes tags (use rdstation_tag_contact). Works only " +
      "for the verified customer of the conversation; for an unverified visitor use " +
      "rdstation_record_conversion. RD Station allows 24 updates per contact per day.",
    {
      email: emailArg,
      phone: phoneArg,
      ...profileShape,
      custom_fields: customFieldsArg,
    },
    handle(async (args, extra) => {
      const { keys } = ownContactKeys(args, extra, {
        unverifiedHint: "Use rdstation_record_conversion to capture what the visitor told you.",
      });
      const customFields = await marketing.resolveCustomFields(args.custom_fields);
      const changes = { ...profileOf(args), ...customFields };
      if (!Object.keys(changes).length) {
        throw toolError("BAD_INPUT", "Nothing to save: give at least one field to change.");
      }
      const { path, extra: other } = identify(keys, Boolean(args.phone));
      const saved = await marketing.patchContact(path, { ...changes, ...other });
      return compact({
        saved: true,
        uuid: saved?.uuid,
        changed: Object.keys(changes),
        summary: `Saved ${Object.keys(changes).join(", ")} for ${keys.email || keys.phone} in RD Station Marketing.`,
      });
    }),
  );

  server.tool(
    "rdstation_tag_contact",
    "Add and/or remove tags on a customer's RD Station Marketing contact (tags drive " +
      "segmentations and automation flows). The contact must exist; capture a new one with " +
      "rdstation_record_conversion (which also takes tags). Works only for the verified customer " +
      "of the conversation. Returns the contact's tags after the change.",
    {
      email: emailArg,
      phone: phoneArg,
      add: tagsArg("Tags to add."),
      remove: tagsArg("Tags to remove."),
    },
    handle(async (args, extra) => {
      const { keys } = ownContactKeys(args, extra, {
        unverifiedHint: "Use rdstation_record_conversion with tags to tag a new lead.",
      });
      const add = parseTags(args.add);
      const remove = parseTags(args.remove);
      if (!add.length && !remove.length) {
        throw toolError("BAD_INPUT", "Give at least one tag to add or remove.");
      }
      const { path } = identify(keys, false);
      const notFound = () =>
        toolError(
          "NOT_FOUND",
          `No RD Station Marketing contact with ${keys.email || keys.phone}. Capture them first ` +
            "with rdstation_record_conversion (it accepts tags).",
        );

      let tags;
      if (!remove.length) {
        // Adding only: the tag endpoint adds without touching the other tags.
        try {
          tags = (await marketing.addTags(path, add))?.tags;
        } catch (err) {
          if (err.status === 404) throw notFound();
          throw err;
        }
      } else {
        // Removing: PATCH replaces the whole list, so read it first.
        const found = await marketing.getContact(path);
        if (!found) throw notFound();
        const drop = new Set(remove.map(fold));
        const current = (found.tags || []).filter((t) => !drop.has(fold(t)));
        const next = [...current, ...add.filter((t) => !current.some((c) => fold(c) === fold(t)))];
        tags = (await marketing.patchContact(path, { tags: next }))?.tags ?? next;
      }
      return {
        tags: tags || [],
        summary:
          [add.length && `Added ${add.join(", ")}`, remove.length && `Removed ${remove.join(", ")}`]
            .filter(Boolean)
            .join(". ") + `. Tags now: ${(tags || []).join(", ") || "none"}.`,
      };
    }),
  );
}

module.exports = { registerMarketingTools };
