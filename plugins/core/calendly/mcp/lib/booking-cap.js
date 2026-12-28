/**
 * A per-process ceiling on bookings made from chat, so one conversation cannot
 * flood the business's calendar (or someone's inbox with invitations).
 *
 * create_booking runs without a person's approval, and anyone in the chat may
 * book. So, for every caller but the business's own team (staff):
 *  - at most MAX_PER_EMAIL bookings per invited email per hour;
 *  - at most MAX_PER_PROCESS bookings per hour in total for bookings that
 *    invite anyone but the caller's own verified email (other addresses can be
 *    made up, so the per-email cap alone does not bound a flood).
 * Counts live in memory and reset when the plugin process restarts; that is
 * enough to stop a runaway or abusive chat, not a quota.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_EMAIL = 3;
const MAX_PER_PROCESS = 30;
const UNVERIFIED = "*unverified*";

/** key → timestamps (ms) of bookings in the last window. */
const recent = new Map();

function countFor(key, now) {
  const kept = (recent.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (kept.length) recent.set(key, kept);
  else recent.delete(key);
  return kept.length;
}

/**
 * Throws PRECONDITION (reason BOOKING_LIMIT) when this booking would go over a
 * cap; otherwise counts it. Call right before the booking request is sent: an
 * attempt counts even if the provider then fails, since it may have gone through.
 * @param {{ trust: string }} identity  callerIdentity(extra)
 * @param {string[]} emails  every address the booking invites (lower-cased)
 * @param {number} [now]
 * @param {boolean} [ownInvite]  only the caller's own verified email is invited
 */
function takeBookingSlot(
  identity,
  emails,
  now = Date.now(),
  ownInvite = identity.trust === "verified",
) {
  if (identity.trust === "staff") return;
  const keys = [...new Set(emails.map((e) => `email:${String(e).trim().toLowerCase()}`))];
  if (keys.some((key) => countFor(key, now) >= MAX_PER_EMAIL)) {
    throw toolError(
      "PRECONDITION",
      `NOT DONE. ${MAX_PER_EMAIL} appointments were already booked for this email from chat in ` +
        "the last hour, which is the limit. Do not try again; hand the conversation to the team " +
        "if the customer needs another one.",
      { details: { reason: "BOOKING_LIMIT" } },
    );
  }
  const unverified = !ownInvite;
  if (unverified && countFor(UNVERIFIED, now) >= MAX_PER_PROCESS) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Too many appointments were booked from chat in the last hour. Do not try " +
        "again; hand the conversation to the team to book it.",
      { details: { reason: "BOOKING_LIMIT" } },
    );
  }
  for (const key of keys) recent.set(key, [...(recent.get(key) || []), now]);
  if (unverified) recent.set(UNVERIFIED, [...(recent.get(UNVERIFIED) || []), now]);
}

/** Tests: forget every count. */
function resetBookingCaps() {
  recent.clear();
}

module.exports = { takeBookingSlot, resetBookingCaps, MAX_PER_EMAIL, MAX_PER_PROCESS, WINDOW_MS };
