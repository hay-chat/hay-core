/**
 * Bookable slots: working hours minus busy time, in the business's time zone.
 *
 * Pure (no I/O) so the rules every write re-checks live in one place:
 *  - slots start at the opening of each working range and step by the slot
 *    length; a slot must end inside its range;
 *  - wall times are converted per day, so a DST change moves nothing (a
 *    09:00 opening stays 09:00 local), and a wall time skipped by the clocks
 *    changing is left out;
 *  - a slot needs `minNoticeMinutes` from now and must start within
 *    `maxDaysAhead` days;
 *  - a slot may not overlap busy time widened by `bufferMinutes` on both sides
 *    (the gap kept between appointments).
 */

const { MINUTE_MS, DAY_MS, zonedToUtc, addDays, weekday, daysBetween } = require("./time");

/** True when [aStart, aEnd) and [bStart, bEnd) share any instant. */
function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * @param {object} p
 * @param {{year:number,month:number,day:number}} p.from  first local day (inclusive)
 * @param {{year:number,month:number,day:number}} p.to    last local day (inclusive)
 * @param {string} p.tz
 * @param {Record<number, Array<[number, number]>>} p.week  from parseWorkingHours
 * @param {number} p.slotMinutes
 * @param {number} [p.bufferMinutes]
 * @param {number} [p.minNoticeMinutes]
 * @param {number} [p.maxDaysAhead]
 * @param {Array<{start: Date, end: Date}>} [p.busy]
 * @param {Date} [p.now]
 * @returns {Array<{start: Date, end: Date}>} in time order
 */
function computeSlots({
  from,
  to,
  tz,
  week,
  slotMinutes,
  bufferMinutes = 0,
  minNoticeMinutes = 0,
  maxDaysAhead = 60,
  busy = [],
  now = new Date(),
}) {
  const earliest = now.getTime() + minNoticeMinutes * MINUTE_MS;
  const latest = now.getTime() + maxDaysAhead * DAY_MS;
  const slotMs = slotMinutes * MINUTE_MS;
  const bufferMs = bufferMinutes * MINUTE_MS;
  const blocked = busy.map((b) => [b.start.getTime() - bufferMs, b.end.getTime() + bufferMs]);

  const slots = [];
  const days = daysBetween(from, to);
  for (let i = 0; i <= days; i += 1) {
    const day = addDays(from, i);
    for (const [open, close] of week[weekday(day)] ?? []) {
      const closeAt = zonedToUtc(day, close, tz) ?? zonedToUtc(day, close + 60, tz);
      for (let m = open; m + slotMinutes <= close; m += slotMinutes) {
        const start = zonedToUtc(day, m, tz);
        if (!start) continue; // skipped by a spring-forward change
        const s = start.getTime();
        const e = s + slotMs;
        if (closeAt && e > closeAt.getTime()) continue;
        if (s < earliest || s > latest) continue;
        if (blocked.some(([bs, be]) => overlaps(s, e, bs, be))) continue;
        slots.push({ start, end: new Date(e) });
      }
    }
  }
  return slots.sort((a, b) => a.start - b.start);
}

module.exports = { computeSlots, overlaps };
