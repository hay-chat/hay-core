/**
 * Listings: resolve the property a guest names, and read what may be shared
 * with anyone (public description, amenities, house rules) apart from what
 * only a verified guest of a confirmed stay may see (address, entry details).
 *
 * @see https://open-api-docs.guesty.com/reference/propertieslistinglist.md   GET /listings
 * @see https://open-api-docs.guesty.com/reference/propertieslistingget.md    GET /listings/{id}
 * @see https://open-api-docs.guesty.com/reference/get_properties-house-rules.md
 * @see https://open-api-docs.guesty.com/docs/listing-descriptions.md          publicDescription
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { guestyApi } = require("./client");
const { normalize, OBJECT_ID_RE, clip } = require("./format");

const SEARCH_FIELDS = "title nickname accommodates bedrooms address active";
/** Public listing data. address is requested for city/country only (see publicListing). */
const PUBLIC_FIELDS =
  "title nickname propertyType roomType accommodates bedrooms bathrooms beds address timezone " +
  "defaultCheckInTime defaultCheckOutTime terms amenities publicDescription prices";
/** What the check-in tool needs: never returned by the public tool. */
const ARRIVAL_FIELDS =
  "title nickname address timezone defaultCheckInTime defaultCheckOutTime checkInInstructions publicDescription";

const MAX_CANDIDATES = 8;

const listingName = (l) => l?.title || l?.nickname || "Listing";

/** City and country only: the street address waits for a verified, confirmed stay. */
function publicPlace(listing) {
  const a = listing?.address || {};
  const parts = [a.city, a.country].filter((p) => typeof p === "string" && p.trim());
  return parts.length ? parts.join(", ") : null;
}

function candidate(l) {
  return { listingId: l._id, title: listingName(l), place: publicPlace(l), sleeps: l.accommodates ?? null };
}

function scoreMatch(listing, query) {
  const names = [listing.title, listing.nickname].map(normalize).filter(Boolean);
  if (names.some((n) => n === query)) return 3;
  if (names.some((n) => n.includes(query))) return 2;
  const words = query.split(" ").filter((w) => w.length > 1);
  if (words.length && names.some((n) => words.every((w) => n.includes(w)))) return 1;
  return 0;
}

async function getListing(id, fields) {
  try {
    return await guestyApi("GET", `/listings/${encodeURIComponent(id)}`, { query: { fields } });
  } catch (err) {
    if (err?.status === 404) {
      throw toolError(
        "NOT_FOUND",
        "No Guesty listing with that id. Call guesty_get_listing_info with the property's name instead.",
        { details: { field: "listing" } },
      );
    }
    throw err;
  }
}

/**
 * The listing a guest means: an id, or a (partial) name matched leniently.
 * With no name, the account's only active listing. Ambiguity is an error
 * carrying the candidates, never a guess.
 */
async function resolveListing(input, fields = PUBLIC_FIELDS) {
  const q = String(input || "").trim();
  if (OBJECT_ID_RE.test(q)) return getListing(q, fields);

  const query = normalize(q);
  let found = [];
  if (query) {
    const res = await guestyApi("GET", "/listings", {
      query: { q, fields: SEARCH_FIELDS, limit: 25, active: true },
    });
    // `q` also matches the internal note and the street address: keep name
    // matches only, so a guessed address never confirms which listing is there.
    found = (res?.results || []).filter((l) => scoreMatch(l, query) > 0);
    if (!found.length) {
      const all = await guestyApi("GET", "/listings", {
        query: { fields: SEARCH_FIELDS, limit: 100, active: true },
      });
      found = (all?.results || []).filter((l) => scoreMatch(l, query) > 0);
    }
  } else {
    const all = await guestyApi("GET", "/listings", {
      query: { fields: SEARCH_FIELDS, limit: MAX_CANDIDATES + 1, active: true },
    });
    found = all?.results || [];
    if (found.length !== 1) {
      throw toolError(
        "BAD_INPUT",
        "Which property? Ask the guest for the property's name, or pass the listingId from " +
          "guesty_find_reservation.",
        { details: { field: "listing", matches: found.slice(0, MAX_CANDIDATES).map(candidate) } },
      );
    }
  }

  if (found.length > 1 && query) {
    const best = Math.max(...found.map((l) => scoreMatch(l, query)));
    const top = found.filter((l) => scoreMatch(l, query) === best);
    if (best > 0 && top.length === 1) found = top;
  }
  if (!found.length) {
    throw toolError(
      "NOT_FOUND",
      `No active Guesty listing called "${q}". Ask the guest for the property's name as it ` +
        "appears in their booking.",
      { details: { field: "listing" } },
    );
  }
  if (found.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `Several properties match "${q}". Ask the guest which one they mean.`,
      { details: { field: "listing", matches: found.slice(0, MAX_CANDIDATES).map(candidate) } },
    );
  }
  return getListing(found[0]._id, fields);
}

/** House rules of one listing, or null when Guesty has none for it. */
async function getHouseRules(listingId) {
  try {
    const res = await guestyApi("GET", "/properties/house-rules/", {
      query: { propertyIds: listingId },
    });
    const rules = Array.isArray(res) ? res[0] : null;
    if (!rules) return null;
    const quiet = rules.quietHours?.set ? `${rules.quietHours.start}–${rules.quietHours.end}` : null;
    return {
      petsAllowed: rules.petsAllowed ?? null,
      petsCharged: rules.petsCharged ?? null,
      smokingAllowed: rules.smokingAllowed ?? null,
      partiesAllowed: rules.partiesAllowed ?? null,
      suitableForChildren: rules.suitableForChildren ?? null,
      suitableForInfants: rules.suitableForInfants ?? null,
      quietHours: quiet,
      minimumAge: rules.minimumAge ?? null,
      additionalRules: clip(rules.additionalRules),
    };
  } catch (err) {
    if (err?.status === 404 || err?.status === 403) return null;
    throw err;
  }
}

/**
 * What anyone may be told about a listing. `publicDescription.access` (entry
 * instructions) and the street address are left out on purpose.
 */
function publicListing(listing) {
  const d = listing.publicDescription || {};
  const terms = listing.terms || {};
  const prices = listing.prices || {};
  return {
    listingId: listing._id,
    title: listingName(listing),
    place: publicPlace(listing),
    propertyType: listing.propertyType || null,
    roomType: listing.roomType || null,
    sleeps: listing.accommodates ?? null,
    bedrooms: listing.bedrooms ?? null,
    beds: listing.beds ?? null,
    bathrooms: listing.bathrooms ?? null,
    checkInTime: listing.defaultCheckInTime || null,
    checkOutTime: listing.defaultCheckOutTime || null,
    timezone: listing.timezone || null,
    minNights: terms.minNights ?? null,
    maxNights: terms.maxNights ?? null,
    cancellationPolicy: terms.cancellation || null,
    amenities: Array.isArray(listing.amenities) ? listing.amenities : [],
    description: {
      summary: clip(d.summary),
      space: clip(d.space),
      neighborhood: clip(d.neighborhood),
      transit: clip(d.transit),
      notes: clip(d.notes),
      houseRules: clip(d.houseRules),
    },
    nightlyFrom:
      prices.basePrice !== undefined && prices.basePrice !== null
        ? { amount: prices.basePrice, currency: prices.currency || null }
        : null,
    cleaningFee:
      prices.cleaningFee !== undefined && prices.cleaningFee !== null
        ? { amount: prices.cleaningFee, currency: prices.currency || null }
        : null,
  };
}

module.exports = {
  resolveListing,
  getListing,
  getHouseRules,
  publicListing,
  publicPlace,
  listingName,
  candidate,
  PUBLIC_FIELDS,
  ARRIVAL_FIELDS,
};
