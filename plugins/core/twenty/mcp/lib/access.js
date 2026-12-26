/**
 * Who may use which tool, and how ids go into request paths.
 *
 * The CRM holds the business's own records, so a customer conversation reaches
 * only the customer's own person record and may add records, never browse.
 */

const { z } = require("zod");
const { callerIdentity, assertOwnsRecord, NOT_VERIFIED } = require("@hay/plugin-sdk/identity");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { twentyApi } = require("./client");

const STAFF_ONLY = "Only the team can do this; it is not available in a customer conversation.";

function staffOnly(extra) {
  if (callerIdentity(extra).trust !== "staff") throw toolError("PRECONDITION", STAFF_ONLY);
}

/** Related records are embedded only for staff. */
const depthFor = (identity) => (identity.trust === "staff" ? undefined : 0);

const assertOwnsPerson = (identity, person) =>
  assertOwnsRecord(identity, {
    emails: [person?.emails?.primaryEmail, ...(person?.emails?.additionalEmails ?? [])],
    phones: [person?.phones?.primaryPhoneNumber],
  });

/** Fetch a person the caller may see: any for staff, otherwise only their own. */
async function loadOwnPerson(identity, personId) {
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  const res = await twentyApi("GET", `/people/${pathId(personId)}`, {
    query: { depth: depthFor(identity) },
  });
  const person = res?.data?.person;
  if (identity.trust !== "staff") assertOwnsPerson(identity, person);
  return person;
}

const UNVERIFIED_TITLE = "[Unverified chat] ";
const UNVERIFIED_LABEL =
  "[Unverified chat input: written from a customer conversation. Check before acting on it.]";

/** A title and body as they are stored: marked unless staff wrote them. */
function labelUnverified(identity, title, body) {
  if (identity.trust === "staff") return { title, body };
  return {
    title: UNVERIFIED_TITLE + title,
    body: body ? `${UNVERIFIED_LABEL}\n\n${body}` : UNVERIFIED_LABEL,
  };
}

/** An id as one URL path segment. */
function pathId(id) {
  if (id === "" || id === "." || id === "..") throw toolError("BAD_INPUT", "Invalid record ID.");
  return encodeURIComponent(id);
}

const objectNamePlural = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9]*$/, "Use the object's plural REST name")
  .describe("Object plural REST name (e.g. 'opportunities')");

module.exports = {
  staffOnly,
  depthFor,
  loadOwnPerson,
  labelUnverified,
  pathId,
  objectNamePlural,
};
