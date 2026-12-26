/**
 * A per-process ceiling on tickets opened from chat, so one conversation
 * cannot flood the team's queue.
 *
 * zoho_desk_create_ticket runs without a person's approval, and anyone in the
 * chat may ask for it. So, for every caller but the business's own team
 * (staff):
 *  - at most MAX_PER_CONTACT tickets per customer email or phone per hour;
 *  - at most MAX_PER_PROCESS tickets per hour in total for callers that are
 *    not verified (an email or phone can be made up, so the per-contact cap
 *    alone does not bound a flood).
 * Counts live in memory and reset when the plugin process restarts; that is
 * enough to stop a runaway or abusive chat, not a quota.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_CONTACT = 3;
const MAX_PER_PROCESS = 30;
const UNVERIFIED = "*unverified*";

/** key → timestamps (ms) of tickets in the last window. */
const recent = new Map();

function countFor(key, now) {
  const kept = (recent.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (kept.length) recent.set(key, kept);
  else recent.delete(key);
  return kept.length;
}

/**
 * Throws PRECONDITION (reason TICKET_LIMIT) when this ticket would go over a
 * cap; otherwise counts it. Call right before the ticket is created: an attempt
 * counts even if Zoho Desk then fails, since it may have gone through.
 * @param {{ trust: string }} identity  callerIdentity(extra)
 * @param {{ email?: string, phone?: string }} contact  how the team will reach the customer
 * @param {number} [now]
 */
function takeTicketSlot(identity, { email, phone }, now = Date.now()) {
  if (identity.trust === "staff") return;
  const keys = [];
  if (email) keys.push(`email:${email.trim().toLowerCase()}`);
  if (phone) keys.push(`phone:${phone.replace(/\D/g, "")}`);
  const unverified = identity.trust !== "verified";
  if (
    keys.some((key) => countFor(key, now) >= MAX_PER_CONTACT) ||
    (unverified && countFor(UNVERIFIED, now) >= MAX_PER_PROCESS)
  ) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Too many tickets were opened from chat in the last hour. Do not try again; " +
        "tell the customer the team already has their earlier request or can be reached " +
        "directly.",
      { details: { reason: "TICKET_LIMIT" } },
    );
  }
  for (const key of keys) recent.set(key, [...(recent.get(key) || []), now]);
  if (unverified) recent.set(UNVERIFIED, [...(recent.get(UNVERIFIED) || []), now]);
}

/** Tests: forget every count. */
function resetTicketCaps() {
  recent.clear();
}

module.exports = { takeTicketSlot, resetTicketCaps, MAX_PER_CONTACT, MAX_PER_PROCESS, WINDOW_MS };
