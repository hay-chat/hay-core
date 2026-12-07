/**
 * Guest-support tools over one reservation. Every tool here starts with the
 * same gate (lib/reservations.js → loadGatedReservation): confirmation code
 * plus an email, phone or last name that matches the guest, unless core
 * verified the guest or the team is typing.
 *
 *   guesty_find_reservation       the stay: property, dates, status, channel, guests, payment
 *   guesty_get_check_in_details   address, entry instructions, door code (confirmed + near arrival)
 *   guesty_add_reservation_note   internal comment on the reservation
 *   guesty_hand_off_to_team       internal note in the reservation's Guesty inbox conversation
 *   guesty_report_issue           a task for the team (maintenance, cleaning, check-in…)
 *
 * @see https://open-api-docs.guesty.com/reference/reservationaccesscodecontroller_getlocksandcodesbyreservation.md
 * @see https://open-api-docs.guesty.com/reference/reservationcommentsopenapicontroller_createcomment.md
 * @see https://open-api-docs.guesty.com/reference/post_communication-conversations-conversationid-posts.md
 * @see https://open-api-docs.guesty.com/reference/post_tasks-open-api-create-single-task.md
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { guestyApi } = require("../lib/client");
const {
  loadGatedReservation,
  getConversationId,
  loadPayment,
  shapeReservation,
  ARRIVAL_STATUSES,
} = require("../lib/reservations");
const { getListing, ARRIVAL_FIELDS } = require("../lib/listings");
const { addDays, todayIn, formatDay, formatMoney, clip, normalize } = require("../lib/format");

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const LISTING_BASICS = "title nickname timezone defaultCheckInTime defaultCheckOutTime";
const NOTE_PREFIX = "Hay.chat assistant: ";
const MAX_TEXT = 3500;

/** The gate's arguments, shared by every tool in this file. */
const GATE = {
  confirmationCode: z
    .string()
    .describe('The confirmation code on the guest\'s booking (e.g. "HMABCD1234" on Airbnb, "GY-h5SdcsBL" for direct bookings).'),
  email: z.string().optional().describe("Email the guest gave you for the booking."),
  phone: z.string().optional().describe("Phone the guest gave you for the booking."),
  lastName: z.string().optional().describe("Last name the guest gave you for the booking."),
};

function checkInDaysBefore() {
  const n = Number(process.env.GUESTY_CHECKIN_DAYS_BEFORE);
  return Number.isInteger(n) && n >= 0 ? n : 2;
}

function stayLine(r) {
  return (
    `${r.confirmationCode}: ${r.listing.title || "property"}, ${formatDay(r.checkIn)} → ` +
    `${formatDay(r.checkOut)} (${r.nights ?? "?"} nights), ${r.statusLabel}, booked via ${r.channel}`
  );
}

function paymentLine(payment) {
  if (payment.paidThrough) return `Paid through ${payment.paidThrough}.`;
  const parts = [];
  if (payment.total !== null) parts.push(`total ${formatMoney(payment.total, payment.currency)}`);
  if (payment.balance !== null) parts.push(`folio balance ${formatMoney(payment.balance, payment.currency)}`);
  return parts.length ? `Payment: ${parts.join(", ")}.` : "";
}

/** Plain text a guest or the agent wrote, bounded. */
function requireText(value, field, what) {
  const text = String(value || "").trim();
  if (!text) throw toolError("BAD_INPUT", `Pass ${what}.`, { details: { field } });
  return text.slice(0, MAX_TEXT);
}

const ISSUE_TYPES = [
  [/clean|dirty|towel|linen|trash|garbage|sheets?/, "cleaning"],
  [/check ?in|key|lock|code|door|access|get in/, "check-in"],
  [/missing|supplies|inventory|toilet paper|soap|shampoo|coffee/, "inventory"],
  [/broken|leak|repair|heating|hot water|\bac\b|air ?con|wifi|internet|power|electric|plumb|maintenance/, "maintenance"],
];

/** "AC broken", "maintenance", "no hot water" → a Guesty task type. */
function issueType(category, description) {
  const key = normalize(category || description);
  for (const [re, type] of ISSUE_TYPES) if (re.test(key)) return type;
  return "issue";
}

function priority(urgency) {
  const key = normalize(urgency);
  if (/\b(urgent|high|emergency|asap|now)\b/.test(key)) return "high";
  if (/\b(low|whenever|minor)\b/.test(key)) return "low";
  return "medium";
}

function registerReservationTools(server) {
  server.registerTool(
    "guesty_find_reservation",
    {
      description:
        "Find the guest's reservation by confirmation code and show the stay: property, " +
        "check-in/check-out dates and times, nights, status, channel (Airbnb, Booking.com, Vrbo, " +
        "direct), number of guests and payment (total, folio balance, or 'paid through Airbnb'). " +
        "Unless this conversation's guest is verified, pass the email, phone or last name the " +
        "guest gave you; it must match the booking. Never shares the address or door code: use " +
        "guesty_get_check_in_details for that.",
      inputSchema: GATE,
    },
    async (args, extra) => {
      try {
        const { reservation, guest } = await loadGatedReservation(callerIdentity(extra), args);
        const listingId = reservation.stay?.[0]?.listingId;
        const [listing, payment] = await Promise.all([
          listingId ? getListing(listingId, LISTING_BASICS).catch(() => null) : null,
          loadPayment(reservation),
        ]);
        const shaped = shapeReservation(reservation, guest, listing);
        const next = [];
        if (ARRIVAL_STATUSES.has(shaped.status)) {
          next.push("For the address, entry instructions or door code call guesty_get_check_in_details.");
        }
        if (!payment.paidThrough && payment.balance !== null && payment.balance > 0) {
          next.push(
            "The folio shows an open balance; confirm with the team (guesty_hand_off_to_team) " +
              "before asking the guest to pay.",
          );
        }
        if (payment.total === null && payment.balance === null && !payment.paidThrough) {
          next.push("Guesty did not share payment details for this booking; hand off payment questions to the team.");
        }
        return ok({
          ...shaped,
          payment,
          summary: `${stayLine(shaped)}. ${paymentLine(payment)}`.trim(),
          next: next.length ? next.join(" ") : undefined,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "guesty_get_check_in_details",
    {
      description:
        "Check-in details for the guest's confirmed reservation: full address, check-in and " +
        "check-out times, entry instructions and the door/lock code. Shared only when the " +
        "booking is confirmed (or the guest is checked in), the gate matches, and arrival is " +
        "near (from a few days before check-in until check-out). Never pass these details on " +
        "to anyone but that guest.",
      inputSchema: GATE,
    },
    async (args, extra) => {
      try {
        const { reservation, guest } = await loadGatedReservation(callerIdentity(extra), args);
        if (!ARRIVAL_STATUSES.has(reservation.status)) {
          throw toolError(
            "PRECONDITION",
            `This reservation is ${reservation.status}, not confirmed, so check-in details ` +
              "cannot be shared. Tell the guest the details come once the booking is confirmed, " +
              "or hand off to the team.",
            { details: { reason: "NOT_CONFIRMED", status: reservation.status } },
          );
        }
        const listingId = reservation.stay?.[0]?.listingId;
        if (!listingId) throw toolError("NOT_FOUND", "This reservation has no property assigned yet. Hand off to the team.");
        const listing = await getListing(listingId, ARRIVAL_FIELDS);
        const today = todayIn(listing.timezone);
        const opensOn = addDays(reservation.checkInDateLocalized, -checkInDaysBefore());
        if (today < opensOn) {
          throw toolError(
            "PRECONDITION",
            `Check-in details for this stay are shared from ${formatDay(opensOn)}. Tell the ` +
              "guest they can ask again then (they also receive them from the host before arrival).",
            { details: { reason: "TOO_EARLY", availableFrom: opensOn } },
          );
        }
        if (today > reservation.checkOutDateLocalized) {
          throw toolError(
            "PRECONDITION",
            "This stay has ended, so check-in details are no longer shared. Hand off to the team if the guest needs access.",
            { details: { reason: "STAY_ENDED" } },
          );
        }

        let codes = [];
        try {
          const res = await guestyApi("GET", "/guest-code", { query: { reservationId: reservation.reservationId } });
          const arrived = today >= reservation.checkInDateLocalized;
          codes = (res?.codes || [])
            .filter((c) => c.purpose === "GUEST" || (arrived && c.purpose === "GUEST_BACKUP"))
            .map((c) => ({
              code: c.code,
              backup: c.purpose === "GUEST_BACKUP",
              validFrom: c.startsAt || null,
              validUntil: c.endsAt || null,
            }));
        } catch (err) {
          // No smart lock connected, or the add-on is off: fall back to the key code note.
          if (![400, 403, 404].includes(err?.status)) throw err;
        }
        const keyCode = String(reservation.notes?.keyCode || "").trim() || null;

        const a = listing.address || {};
        const instructions = listing.checkInInstructions || {};
        const d = listing.publicDescription || {};
        const shaped = shapeReservation(reservation, guest, listing);
        const doorCode = codes.find((c) => !c.backup)?.code || keyCode;
        return ok({
          ...shaped,
          address: {
            full: a.full || null,
            apartment: a.apartment || null,
            floor: a.floor || null,
            unitNumber: a.unitNumber || null,
            buildingName: a.buildingName || null,
          },
          entry: {
            primary: clip(instructions.primaryCheckIn),
            alternative: clip(instructions.alternativeCheckIn),
            notes: clip(instructions.notes),
            access: clip(d.access),
            pictureUrls: Array.isArray(instructions.pictureUrls) ? instructions.pictureUrls.slice(0, 10) : [],
          },
          doorCodes: codes,
          keyCode,
          summary:
            `${shaped.listing.title || "The property"} is at ${a.full || "an address not set in Guesty"}. ` +
            `Check-in from ${shaped.checkInTime || "the usual time"} on ${formatDay(shaped.checkIn)}, ` +
            `check-out by ${shaped.checkOutTime || "the usual time"} on ${formatDay(shaped.checkOut)}.` +
            (doorCode ? ` Door code: ${doorCode}.` : " No door code is set in Guesty."),
          next: doorCode
            ? "Give these details to this guest only, in this conversation."
            : "If the guest cannot get in, hand off to the team with guesty_hand_off_to_team.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "guesty_add_reservation_note",
    {
      description:
        "Add an internal comment to the guest's reservation in Guesty (the team sees it; the " +
        "guest does not), e.g. 'Guest arrives around 22:00' or 'Asked for a baby cot'. Gated " +
        "like guesty_find_reservation.",
      inputSchema: {
        ...GATE,
        note: z.string().describe("The note, in a sentence or two (e.g. \"Late arrival, around 23:00\")."),
      },
    },
    async ({ note, ...gate }, extra) => {
      try {
        const text = requireText(note, "note", "the note to add");
        const { reservation } = await loadGatedReservation(callerIdentity(extra), gate);
        await guestyApi("POST", `/reservations-v3/${encodeURIComponent(reservation.reservationId)}/comments`, {
          body: { body: NOTE_PREFIX + text },
        });
        return ok({
          added: true,
          reservationId: reservation.reservationId,
          confirmationCode: reservation.confirmationCode,
          summary: `Noted on reservation ${reservation.confirmationCode}: "${text}".`,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "guesty_hand_off_to_team",
    {
      description:
        "Hand the guest's request to the host's team: posts an internal note in the " +
        "reservation's Guesty inbox conversation (not sent to the guest), so the team picks it " +
        "up where they answer this guest. Use for requests you cannot settle (early check-in, " +
        "refunds, complaints, changes). Gated like guesty_find_reservation.",
      inputSchema: {
        ...GATE,
        message: z
          .string()
          .describe("What the guest needs, in the team's terms (e.g. \"Asks for early check-in at 11:00 on 14 Mar\")."),
      },
    },
    async ({ message, ...gate }, extra) => {
      try {
        const text = requireText(message, "message", "what the guest needs");
        const { reservation } = await loadGatedReservation(callerIdentity(extra), gate);
        const conversationId = await getConversationId(reservation.reservationId);
        if (conversationId) {
          await guestyApi("POST", `/communication/conversations/${encodeURIComponent(conversationId)}/posts`, {
            body: { module: { type: "note" }, body: NOTE_PREFIX + text },
          });
        } else {
          // No inbox thread for this booking: leave it on the reservation instead.
          await guestyApi("POST", `/reservations-v3/${encodeURIComponent(reservation.reservationId)}/comments`, {
            body: { body: NOTE_PREFIX + text },
          });
        }
        return ok({
          handedOff: true,
          where: conversationId ? "inbox_conversation" : "reservation_comment",
          confirmationCode: reservation.confirmationCode,
          summary:
            `Passed to the team on reservation ${reservation.confirmationCode}` +
            `${conversationId ? " (in the Guesty inbox)" : ""}: "${text}".`,
          next: "Tell the guest the team has the request and will reply; do not promise an outcome.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "guesty_report_issue",
    {
      description:
        "Report a problem at the property during the guest's stay (broken AC, no hot water, " +
        "missing towels, can't open the door) as a task for the host's team in Guesty, linked to " +
        "the reservation and property. Gated like guesty_find_reservation.",
      inputSchema: {
        ...GATE,
        issue: z.string().describe("What is wrong, in the guest's words (e.g. \"The shower has no hot water\")."),
        category: z
          .string()
          .optional()
          .describe("maintenance, cleaning, check-in, inventory or other; free text is mapped (e.g. \"wifi\" → maintenance)."),
        urgency: z.string().optional().describe("high, medium (default) or low; \"urgent\" counts as high."),
      },
    },
    async ({ issue, category, urgency, ...gate }, extra) => {
      try {
        const text = requireText(issue, "issue", "what is wrong");
        const { reservation } = await loadGatedReservation(callerIdentity(extra), gate);
        const type = issueType(category, text);
        const level = priority(urgency);
        const title = `Guest report: ${text.length > 60 ? `${text.slice(0, 59)}…` : text}`;
        const task = await guestyApi("POST", "/tasks-open-api/create-single-task", {
          body: {
            title,
            description: `${NOTE_PREFIX}${text}\nReservation ${reservation.confirmationCode}.`,
            type,
            priority: level,
            listingId: reservation.stay?.[0]?.listingId,
            reservationId: reservation.reservationId,
          },
        });
        return ok({
          reported: true,
          taskId: task?._id || null,
          type,
          priority: level,
          confirmationCode: reservation.confirmationCode,
          summary: `Reported to the team as a ${level}-priority ${type} task: "${text}".`,
          next: "Tell the guest the team has been told; do not promise a time unless the host's playbook gives one.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerReservationTools, issueType, priority };
