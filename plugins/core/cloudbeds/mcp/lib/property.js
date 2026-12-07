/**
 * The property the connection works on, and its public details.
 *
 *   GET /getHotels         property id, name, time zone, currency
 *                          https://developers.cloudbeds.com/reference/get_gethotels-2
 *   GET /getHotelDetails   address, contacts, check-in/out times, policies, amenities
 *                          https://developers.cloudbeds.com/reference/get_gethoteldetails-2
 *
 * A property API key or OAuth connection usually covers one property. A key
 * made "for the entire organization" covers several; then the merchant sets
 * the Property ID in the plugin settings (CLOUDBEDS_PROPERTY_ID), or every
 * tool refuses with a message saying so. Both answers are cached for the life
 * of the MCP process (the platform restarts it on config changes) so a
 * conversation does not pay for them on every tool call.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { cbGet, setPropertyId } = require("./client");
const { clean, compact } = require("./format");

const DETAILS_TTL_MS = 15 * 60 * 1000;

let propertyPromise = null;
let details = null;

/** Cloudbeds documents propertyCurrency as an object here and an array there. */
function currencyOf(raw) {
  const currency = Array.isArray(raw) ? raw[0] : raw;
  return currency && typeof currency === "object" ? clean(currency.currencyCode) : undefined;
}

async function loadProperty() {
  const configured = clean(process.env.CLOUDBEDS_PROPERTY_ID);
  const response = await cbGet("/getHotels", { propertyIDs: configured, pageSize: 20 });
  const hotels = Array.isArray(response?.data) ? response.data : [];
  const hotel = configured
    ? hotels.find((h) => String(h.propertyID) === configured)
    : hotels.length === 1
      ? hotels[0]
      : null;
  if (!hotel) {
    throw toolError(
      "INTERNAL",
      configured
        ? `This Cloudbeds connection has no access to property ${configured}. The Property ID ` +
            "in the plugin settings needs fixing; hand off to the team."
        : `This Cloudbeds connection covers ${hotels.length || "no"} properties, so the hotel ` +
            "has to set the Property ID in the plugin settings. Hand off to the team.",
    );
  }
  if (!configured) setPropertyId(hotel.propertyID);
  return {
    propertyId: String(hotel.propertyID),
    name: clean(hotel.propertyName),
    timeZone: clean(hotel.propertyTimezone),
    currency: currencyOf(hotel.propertyCurrency),
  };
}

/** `{ propertyId, name, timeZone, currency }` of the connected property. */
function getProperty() {
  if (!propertyPromise) {
    propertyPromise = loadProperty().catch((err) => {
      propertyPromise = null;
      throw err;
    });
  }
  return propertyPromise;
}

/** Remove tags until none are left (a single pass can leave a tag behind). */
function stripTags(text) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/<[^>]*>/g, "");
  } while (out !== previous);
  return out;
}

/** Terms and conditions can run for pages; the agent gets the start as plain text. */
function excerpt(text, max = 1500) {
  const plain = stripTags(
    String(text ?? "")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/(p|li|div)>/gi, "\n"),
  )
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

function shapeDetails(data, property) {
  const address = data.propertyAddress || {};
  const policy = data.propertyPolicy || {};
  const lateCheckOut = policy.propertyLateCheckOutAllowed
    ? compact({
        allowed: true,
        charge:
          policy.propertyLateCheckOutType === "percent"
            ? `${policy.propertyLateCheckOutValue}% of the nightly rate`
            : clean(policy.propertyLateCheckOutValue),
      })
    : { allowed: false };
  return compact({
    propertyId: property.propertyId,
    name: clean(data.propertyName) || property.name,
    type: clean(data.propertyType),
    description: excerpt(data.propertyDescription, 800),
    phone: clean(data.propertyPhone),
    email: clean(data.propertyEmail),
    website: clean(data.propertyWebsite),
    bookingUrl: clean(data.propertyBookingUrl),
    address: [
      address.propertyAddress1,
      address.propertyAddress2,
      address.propertyCity,
      address.propertyState,
      address.propertyZip,
      address.propertyCountry,
    ]
      .map(clean)
      .filter(Boolean)
      .join(", "),
    timeZone: property.timeZone,
    currency: currencyOf(data.propertyCurrency) || property.currency,
    checkInTime: clean(policy.propertyCheckInTime),
    checkOutTime: clean(policy.propertyCheckOutTime),
    lateCheckOut,
    fullPaymentBeforeCheckIn:
      typeof policy.propertyFullPaymentBeforeCheckin === "boolean"
        ? policy.propertyFullPaymentBeforeCheckin
        : undefined,
    amenities: (Array.isArray(data.propertyAmenities) ? data.propertyAmenities : [])
      .map((a) => (typeof a === "string" ? a : clean(a?.name)))
      .filter(Boolean),
    termsAndConditions: excerpt(policy.propertyTermsAndConditions),
  });
}

/** The property's public details (cached for 15 minutes). */
async function getPropertyDetails() {
  if (details && details.until > Date.now()) return details.value;
  const property = await getProperty();
  const response = await cbGet("/getHotelDetails", { propertyID: property.propertyId });
  const value = shapeDetails(response?.data || {}, property);
  details = { value, until: Date.now() + DETAILS_TTL_MS };
  return value;
}

/** Forget cached answers (tests). */
function resetPropertyCache() {
  propertyPromise = null;
  details = null;
  setPropertyId("");
}

module.exports = { getProperty, getPropertyDetails, resetPropertyCache, currencyOf, stripTags };
