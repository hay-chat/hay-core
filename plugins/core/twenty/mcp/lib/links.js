/**
 * Compatibility helpers for data that changed shape between Twenty versions.
 * Customers self-host Twenty, so both shapes are in the wild.
 *
 * - Note/task links (`noteTargets`, `taskTargets`): `companyId` / `personId`
 *   became `targetCompanyId` / `targetPersonId`. Either version answers an
 *   unknown field with HTTP 400, so try the new name and retry with the old one.
 * - Company domains: Twenty 2.38+ stores the bare host (`example.com`), older
 *   versions keep the URL as written (`https://example.com`).
 */

const { twentyApi } = require("./client");

const LINK_FIELDS = {
  person: { current: "targetPersonId", legacy: "personId" },
  company: { current: "targetCompanyId", legacy: "companyId" },
};

async function withLinkField(type, request) {
  const { current, legacy } = LINK_FIELDS[type];
  try {
    return await request(current);
  } catch (err) {
    if (err?.status !== 400 || !String(err.message).includes(current)) throw err;
    return request(legacy);
  }
}

/** Attach a note or task (`source`: `{ noteId }` or `{ taskId }`) to a person or company. */
function createLink(collection, source, type, targetId) {
  return withLinkField(type, (field) =>
    twentyApi("POST", `/${collection}`, { body: { ...source, [field]: targetId } }),
  );
}

/** Links of a person or company, up to `limit`. */
async function listLinks(collection, type, targetId, limit) {
  const res = await withLinkField(type, (field) =>
    twentyApi("GET", `/${collection}`, {
      query: { filter: `${field}[eq]:${targetId}`, limit },
    }),
  );
  return res?.data?.[collection] ?? [];
}

/** Values a domain may be stored under, starting with the input as given. */
function domainLookupValues(input) {
  const raw = String(input).trim();
  const host = raw
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/^www\./, "");
  if (!host) return [raw];
  return [...new Set([raw, host, `https://${host}`, `https://www.${host}`])];
}

module.exports = { createLink, listLinks, domainLookupValues };
