/**
 * Property tool: answer questions about the hotel itself.
 *
 *   cloudbeds_get_property_info   getHotels + getHotelDetails (cached)
 */

const { handle } = require("../lib/format");
const { getPropertyDetails } = require("../lib/property");

function propertySummary(info) {
  const parts = [info.name || "The property"];
  if (info.checkInTime) parts.push(`check-in from ${info.checkInTime}`);
  if (info.checkOutTime) parts.push(`check-out by ${info.checkOutTime}`);
  if (info.timeZone) parts.push(`times in ${info.timeZone}`);
  return `${parts.join(", ")}.`;
}

function registerPropertyTools(server) {
  server.tool(
    "cloudbeds_get_property_info",
    "Read the hotel's own details from Cloudbeds to answer general questions: address, phone, " +
      "email, website and booking link, check-in and check-out times, late check-out rule, " +
      "whether full payment is due before arrival, amenities, and the start of the terms and " +
      "conditions. Use it for 'what time is check-in?', 'do you have parking?', 'where are you?'. " +
      "Answer only from what it returns; if something is not listed, say you will check with " +
      "the team rather than guessing.",
    {},
    handle(async () => {
      const info = await getPropertyDetails();
      return { property: info, summary: propertySummary(info) };
    }),
  );
}

module.exports = { registerPropertyTools };
