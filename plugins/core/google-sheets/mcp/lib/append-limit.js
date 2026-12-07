/**
 * How many rows a chat may add, per MCP server process (one per connected
 * spreadsheet). Without a bound, one conversation (or a script posing as many)
 * could fill the business's sheet with junk rows and use up the Google Sheets
 * write quota, which is per minute and shared by every Hay.chat workspace on
 * the same Google app.
 *
 *   staff (dashboard playground, simulations)  no limit
 *   a verified customer                        VERIFIED_MAX rows per window, per email
 *   anyone else, all together                  UNVERIFIED_MAX rows per window
 *
 * Unverified callers share one budget because nothing tells them apart. A
 * slot is taken before the write, so a call that keeps failing also counts.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");

const WINDOW_MS = 10 * 60 * 1000;
const VERIFIED_MAX = 10;
const UNVERIFIED_MAX = 30;

/** key → timestamps (ms) of rows added within the window. */
const recent = new Map();

/** For tests. */
function resetAppendLimit() {
  recent.clear();
}

/** Throws PRECONDITION when this caller has added too many rows lately; otherwise takes a slot. */
function takeAppendSlot(extra, now = Date.now()) {
  const who = callerIdentity(extra);
  if (who.trust === "staff") return;
  const verified = who.trust === "verified" && who.email;
  const key = verified ? `verified:${who.email.toLowerCase()}` : "unverified";
  const max = verified ? VERIFIED_MAX : UNVERIFIED_MAX;
  const kept = (recent.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (kept.length >= max) {
    recent.set(key, kept);
    throw toolError(
      "PRECONDITION",
      "Too many rows were added from customer conversations in the last few minutes, so no row " +
        "was added. Do not try again now: tell the customer the team will follow up, and hand " +
        "the conversation to the team.",
      { details: { reason: "APPEND_LIMIT" } },
    );
  }
  kept.push(now);
  recent.set(key, kept);
}

module.exports = { takeAppendSlot, resetAppendLimit, WINDOW_MS, VERIFIED_MAX, UNVERIFIED_MAX };
