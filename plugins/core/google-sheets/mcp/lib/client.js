/**
 * Sheets API v4 client (native `fetch`).
 *
 * Docs: https://developers.google.com/workspace/sheets/api/reference/rest
 *   Auth: `Authorization: Bearer <OAuth access token>` (scope drive.file).
 *   Errors: Google JSON error body `{ "error": { "code", "message", "status" } }`.
 *   Limits: https://developers.google.com/workspace/sheets/api/limits
 *     60 read and 60 write requests per minute per user, 300 per project; over that
 *     Google answers 429 and the quota refills after one minute.
 *
 * Env (read at call time so tests can require the module without it):
 *   GOOGLE_SHEETS_ACCESS_TOKEN   the connected account's access token
 *
 * Replay policy: a 429 is never retried here (the quota refills per minute, too
 * long for a chat turn); the agent gets RATE_LIMITED. A transport error or 5xx is
 * replayed for reads only: a re-sent append could add the row twice.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets";
const MAX_READ_RETRIES = 2;
const TIMEOUT_MS = 30000;

const timing = { backoffMs: 400 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tests: short backoff. */
function setTiming(overrides) {
  Object.assign(timing, overrides);
}

function token() {
  const value = (process.env.GOOGLE_SHEETS_ACCESS_TOKEN || "").trim();
  if (!value) {
    throw toolError("INTERNAL", "Google Sheets is not connected (missing access token).");
  }
  return value;
}

/** What the agent should hear for a failed call. */
function providerMessage(status, rawBody, idempotent) {
  let message = "";
  try {
    const err = JSON.parse(rawBody).error;
    if (err && typeof err.message === "string") message = err.message;
  } catch {
    message = "";
  }
  if (status === 401) {
    return "Google rejected the connection (expired or revoked). The business must click Connect again in the Google Sheets plugin.";
  }
  if (status === 403) {
    return (
      "Google refused access to the spreadsheet. Hay.chat can only open the spreadsheet it created; " +
      "the business may need to reconnect Google Sheets. Hand the request to the team."
    );
  }
  if (status === 404) {
    return "The spreadsheet or tab was not found. The business may have deleted or renamed it.";
  }
  if (status === 429) {
    return "Google Sheets is limiting requests right now. Wait about a minute, then try again.";
  }
  if (status >= 500 && !idempotent) {
    return (
      "Google Sheets failed and did not confirm whether this change was saved. Look the row up " +
      "with google_sheets_find_rows before trying again."
    );
  }
  return message
    ? `Google Sheets refused: ${message.slice(0, 300)}`
    : `Google Sheets answered HTTP ${status} with no details.`;
}

class SheetsApiError extends ToolError {
  constructor(method, path, status, rawBody, idempotent) {
    super(codeForHttpStatus(status, { idempotent }), providerMessage(status, rawBody, idempotent), {
      details: { method, path, status },
    });
    this.name = "SheetsApiError";
    this.status = status;
  }
}

/**
 * Call the Sheets API and return the parsed JSON body.
 *
 * @param {string} method
 * @param {string} path - After /v4/spreadsheets, e.g. "/{id}/values/{range}".
 * @param {{ query?: Record<string, unknown>, body?: object }} [options]
 *   Array query values are sent as repeated params (batchGet's `ranges`).
 */
async function sheetsApi(method, path, { query, body } = {}) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(key, String(v)));
    else url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: `Bearer ${token()}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const idempotent = method === "GET";

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && attempt < MAX_READ_RETRIES) {
        attempt += 1;
        await sleep(timing.backoffMs * attempt);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Google Sheets did not respond. Try again in a moment."
          : "Google Sheets did not confirm whether this change was saved. Look the row up with " +
              "google_sheets_find_rows before trying again.",
        { details: { method, path, cause: err instanceof Error ? err.message : String(err) } },
      );
    }

    if (response.status >= 500 && idempotent && attempt < MAX_READ_RETRIES) {
      attempt += 1;
      await sleep(timing.backoffMs * attempt);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new SheetsApiError(method, path, response.status, text, idempotent);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { sheetsApi, setTiming, SheetsApiError, BASE_URL };
