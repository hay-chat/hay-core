/**
 * A per-process ceiling on hand-offs opened from chat, so one conversation
 * cannot flood the team's inbox.
 *
 * helpscout_create_conversation runs without a person's approval, and anyone in
 * the chat may ask for it. So, for every caller but the business's own team
 * (staff):
 *  - at most MAX_PER_EMAIL hand-offs per customer email per hour;
 *  - at most MAX_PER_PROCESS hand-offs per hour in total for emails that are not
 *    the caller's own verified one (an email can be made up, so the per-email
 *    cap alone does not bound a flood).
 * Counts live in memory and reset when the plugin process restarts; that is
 * enough to stop a runaway or abusive chat, not a quota.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_EMAIL = 3;
const MAX_PER_PROCESS = 30;
const UNVERIFIED = "*unverified*";

/** key → timestamps (ms) of hand-offs in the last window. */
const recent = new Map();

function countFor(key, now) {
  const kept = (recent.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (kept.length) recent.set(key, kept);
  else recent.delete(key);
  return kept.length;
}

/**
 * Throws PRECONDITION (reason HANDOFF_LIMIT) when this hand-off would go over a
 * cap; otherwise counts it. Call right before the conversation is created: an
 * attempt counts even if Help Scout then fails, since it may have gone through.
 * @param {{ trust: string }} identity  callerIdentity(extra)
 * @param {string} email  where the team will reply
 * @param {boolean} unverified  the email is not the caller's own verified one
 */
function takeHandoffSlot(identity, email, unverified) {
  if (identity.trust === "staff") return;
  const now = Date.now();
  const key = `email:${email.trim().toLowerCase()}`;
  if (
    countFor(key, now) >= MAX_PER_EMAIL ||
    (unverified && countFor(UNVERIFIED, now) >= MAX_PER_PROCESS)
  ) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Too many conversations were opened from chat in the last hour. Do not try " +
        "again; tell the customer the team already has their earlier request or can be reached " +
        "directly.",
      { details: { reason: "HANDOFF_LIMIT" } },
    );
  }
  recent.set(key, [...(recent.get(key) || []), now]);
  if (unverified) recent.set(UNVERIFIED, [...(recent.get(UNVERIFIED) || []), now]);
}

/** Tests: forget every count. */
function resetHandoffCaps() {
  recent.clear();
}

module.exports = { takeHandoffSlot, resetHandoffCaps, MAX_PER_EMAIL, MAX_PER_PROCESS };
