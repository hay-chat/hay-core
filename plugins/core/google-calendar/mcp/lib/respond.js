/**
 * MCP responses and the customer identity the tools act for.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, assertOwnsRecord } = require("@hay/plugin-sdk/identity");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so every throw becomes a coded MCP error result
 * (`{ code, retryable, message, details? }`). The MCP `extra` (with core's
 * `_meta` identity) is passed through.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

/** Lenient email: trims, lowercases, rejects only what cannot be an address. */
function cleanEmail(value, field = "attendeeEmail") {
  const email = String(value ?? "")
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();
  if (!/^[^\s@()<>,;]+@[^\s@()<>,;]+\.[^\s@()<>,;]+$/.test(email)) {
    throw toolError(
      "BAD_INPUT",
      `"${value ?? ""}" is not an email address. Ask the customer for their email: Google sends ` +
        "the invitation there.",
      { details: { field } },
    );
  }
  return email;
}

const NOT_VERIFIED =
  "NOT DONE. The customer in this conversation is not verified, so their appointments cannot " +
  "be looked up, moved or cancelled here (anyone could type someone else's email). Booking a " +
  "new appointment still works. To change an existing one, the customer can use the links in " +
  "Google's invitation email, or hand the conversation to the team.";

/**
 * The email/phone a lookup may search by: the verified customer's own, or for
 * staff (playground) what they asked. Refuses anyone else and unverified callers.
 */
function customerFor(extra, asked = {}) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (identity.trust === "staff" && !asked.email && !asked.phone) {
    throw toolError(
      "BAD_INPUT",
      "Pass the customer's attendeeEmail to look their appointments up.",
      {
        details: { field: "attendeeEmail" },
      },
    );
  }
  return { identity, ...lookupFor(identity, asked) };
}

/** Throws unless this caller may see/change an appointment with these owners. */
function assertOwner(extra, owners) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  assertOwnsRecord(identity, owners);
  return identity;
}

module.exports = { ok, handle, cleanEmail, customerFor, assertOwner, callerIdentity, NOT_VERIFIED };
