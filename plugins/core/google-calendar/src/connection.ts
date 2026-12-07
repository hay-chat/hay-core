/**
 * Google OAuth endpoints, the scopes this plugin asks for, and the connection
 * test.
 *
 * Scopes are the narrowest that cover the tools (all "sensitive" in Google's
 * classification, none "restricted"):
 *  - calendar.events.owned: create, change and delete events, only on calendars
 *    the connected account owns (narrower than calendar.events).
 *  - calendar.events.freebusy: busy times of calendars the account can see,
 *    without any event details (the conflict calendars may be shared ones).
 *  - calendar.calendarlist.readonly: the calendars' names, time zones and the
 *    account's access role, to check the settings.
 *
 * Google only returns a refresh token with access_type=offline, and only on
 * first consent unless prompt=consent is sent, so both are always sent.
 *
 * @see https://developers.google.com/identity/protocols/oauth2/web-server
 * @see https://developers.google.com/workspace/calendar/api/auth
 */

export const AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events.owned",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
];
export const AUTHORIZATION_PARAMS = {
  access_type: "offline",
  prompt: "consent",
  include_granted_scopes: "true",
};

const API_BASE_URL = "https://www.googleapis.com/calendar/v3";
const VALIDATE_TIMEOUT_MS = 15000;

interface AuthReader {
  get(): { credentials: Record<string, unknown> } | null;
}

/** The connected account's current access token, or null before Connect. */
export function accessTokenOf(auth: AuthReader): string | null {
  const token = auth.get()?.credentials?.accessToken;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

/** The bookable (or conflict) calendar ids from a settings field: comma or newline separated. */
export function calendarList(value: unknown): string[] {
  return String(value ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Check that the connected account can book into every configured calendar:
 * each must be in its calendar list with the "owner" role (the events.owned
 * scope only writes to owned calendars). Returns the calendars' names, or
 * throws a message the merchant can act on.
 */
export async function checkCalendars(
  accessToken: string,
  calendarIds: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const ids = calendarIds.length ? calendarIds : ["primary"];
  const names: string[] = [];
  for (const id of ids) {
    let response: Response;
    try {
      response = await fetchImpl(
        `${API_BASE_URL}/users/me/calendarList/${encodeURIComponent(id)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
          signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not reach Google Calendar: ${message}`);
    }
    if (response.status === 401) {
      throw new Error("Google rejected the connection. Click Connect again.");
    }
    if (response.status === 403) {
      throw new Error(
        "Google did not grant access to your calendars. Click Connect again and tick every " +
          "permission on Google's screen.",
      );
    }
    if (response.status === 404) {
      throw new Error(
        `The calendar "${id}" is not in the connected Google account. Copy its Calendar ID from ` +
          "Google Calendar → Settings → the calendar → Integrate calendar.",
      );
    }
    if (!response.ok) {
      throw new Error(`Google Calendar answered with status ${response.status}. Try again later.`);
    }
    const entry = (await response.json().catch(() => null)) as {
      summary?: string;
      summaryOverride?: string;
      accessRole?: string;
    } | null;
    const name = entry?.summaryOverride || entry?.summary || id;
    if (entry?.accessRole !== "owner") {
      throw new Error(
        `The connected Google account does not own "${name}", so appointments cannot be booked ` +
          "into it. Use a calendar this account owns, or connect with the calendar's owner.",
      );
    }
    names.push(name);
  }
  return names;
}
