/**
 * Customer profiles live in Master Data v1, data entity CL.
 *
 *   GET /api/dataentities/CL/search?email=…&_fields=…
 *   GET /api/dataentities/CL/search?document=…&_fields=…
 *   GET /api/dataentities/CL/search?userId=…&_fields=…   (OMS clientProfileData.userProfileId)
 *
 * https://developers.vtex.com/docs/api-reference/masterdata-api#get-/api/dataentities/-acronym-/search
 * License Manager: Dynamic Storage › Dynamic storage generic resources › Read only documents.
 */

const { vtexApi } = require("./client");
const { digits, text, maskDocument } = require("./format");

const CL_FIELDS = [
  "id",
  "userId",
  "email",
  "firstName",
  "lastName",
  "document",
  "documentType",
  "phone",
  "homePhone",
  "isCorporate",
  "corporateName",
  "createdIn",
].join(",");

/** VTEX hides a buyer's real email in orders behind a Conversation Tracker alias. */
const isAliasEmail = (email) => /@ct\.vtex\.com\.br$/i.test(String(email || "").trim());

/**
 * Search CL by exactly one of email, document or userId. Returns up to `limit` profiles.
 * @param {{ email?: string, document?: string, userId?: string }} by
 */
async function searchProfiles(by, { limit = 5 } = {}) {
  const query = { _fields: CL_FIELDS };
  if (by.email) query.email = by.email.trim().toLowerCase();
  else if (by.document) query.document = digits(by.document);
  else if (by.userId) query.userId = by.userId;
  else return [];
  const rows = await vtexApi("GET", "/api/dataentities/CL/search", {
    query,
    headers: { "REST-Range": `resources=0-${limit}` },
  });
  return Array.isArray(rows) ? rows : [];
}

/** What the agent sees of a profile: no full document number, no internal ids it cannot use. */
function shapeProfile(p) {
  return {
    id: p.id ?? null,
    email: text(p.email),
    firstName: text(p.firstName),
    lastName: text(p.lastName),
    phone: text(p.phone) ?? text(p.homePhone),
    document: maskDocument(p.document),
    documentType: text(p.documentType),
    isCorporate: Boolean(p.isCorporate),
    corporateName: text(p.corporateName),
    createdAt: p.createdIn ?? null,
  };
}

/** Emails/phones on a profile, for the identity checks. */
function profileContacts(p) {
  return {
    emails: [p?.email].filter(Boolean),
    phones: [p?.phone, p?.homePhone].filter(Boolean),
  };
}

module.exports = { searchProfiles, shapeProfile, profileContacts, isAliasEmail, CL_FIELDS };
