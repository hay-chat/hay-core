/**
 * Google OAuth endpoints, the scope this plugin asks for, the spreadsheet Hay.chat
 * creates, and the connection test.
 *
 * Scope: only `drive.file` ("See, edit, create, and delete only the specific Google
 * Drive files you use with this app"), classified non-sensitive and recommended by
 * Google. It reaches only files this app created (or that the user picked with the
 * Google Picker), so Hay.chat cannot see the merchant's other spreadsheets. The Picker
 * cannot run in the plugin settings (the dashboard's Content-Security-Policy allows
 * neither apis.google.com scripts nor Google frames), so the plugin creates the
 * spreadsheet itself and the merchant puts the data the agent may use into it.
 * See README.md for the comparison with the sensitive `spreadsheets` scope.
 *
 * Google only returns a refresh token with access_type=offline, and only on first
 * consent unless prompt=consent is sent, so both are always sent.
 *
 * @see https://developers.google.com/workspace/sheets/api/scopes
 * @see https://developers.google.com/workspace/drive/api/guides/api-specific-auth
 * @see https://developers.google.com/identity/protocols/oauth2/web-server
 */

export const AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OAUTH_SCOPES = ["https://www.googleapis.com/auth/drive.file"];
export const AUTHORIZATION_PARAMS = {
  access_type: "offline",
  prompt: "consent",
  include_granted_scopes: "true",
};

const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE_FILES_API = "https://www.googleapis.com/drive/v3/files";
const TIMEOUT_MS = 15000;

/**
 * Private marker on the spreadsheet this plugin created (Drive appProperties are
 * visible only to this OAuth app), so it is found again without storing its id.
 * @see https://developers.google.com/workspace/drive/api/guides/properties
 */
const MARKER_KEY = "hayChatSheet";
const MARKER_VALUE = "customer-service";

export const NEW_SPREADSHEET_TITLE = "Hay.chat customer service";
export const STARTER_TAB = "Requests";
export const STARTER_COLUMNS = ["Date", "Email", "Name", "Phone", "Request", "Details"];

interface AuthReader {
  get(): { credentials: Record<string, unknown> } | null;
}

/** The connected account's current access token, or null before Connect. */
export function accessTokenOf(auth: AuthReader): string | null {
  const token = auth.get()?.credentials?.accessToken;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

/**
 * The spreadsheet id from what the merchant pasted: a Sheets URL
 * (https://docs.google.com/spreadsheets/d/<id>/edit) or the bare id. Null when empty.
 */
export function spreadsheetIdFrom(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const fromUrl = raw.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
  if (fromUrl) return fromUrl[1];
  if (/^[A-Za-z0-9_-]{20,}$/.test(raw)) return raw;
  throw new Error(
    "The Spreadsheet setting is not a Google Sheets link. Paste the spreadsheet's address " +
      "(https://docs.google.com/spreadsheets/d/…), or leave it empty.",
  );
}

/** Tab names from a settings field: one per line, or separated by ";". */
export function tabList(value: unknown): string[] {
  return String(value ?? "")
    .split(/[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Tab names named at the start of "Tab: Column, Column" lines. */
export function tabsOfColumnLines(value: unknown): string[] {
  return String(value ?? "")
    .split(/[\n;]+/)
    .map((line) => line.split(":")[0].trim())
    .filter(Boolean);
}

type Fetch = typeof fetch;

async function google(
  fetchImpl: Fetch,
  token: string,
  url: string,
  init: { method?: string; body?: unknown } = {},
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Google: ${message}`);
  }
  if (response.status === 401) {
    throw new Error("Google rejected the connection. Click Connect again.");
  }
  if (response.status === 403) {
    throw new Error(
      "Google did not allow this. Click Connect again and allow access on Google's screen. If the " +
        "Spreadsheet setting has a link, it must be a spreadsheet Hay.chat created: Hay.chat can only " +
        "open its own spreadsheets in your Drive.",
    );
  }
  if (response.status === 404) {
    throw new Error(
      "Hay.chat cannot open that spreadsheet. It can only open spreadsheets it created in your Drive: " +
        "leave the Spreadsheet setting empty to use (or create) Hay.chat's spreadsheet, and copy your " +
        "tabs into it.",
    );
  }
  if (response.status === 429) {
    throw new Error("Google is limiting requests right now. Wait a minute and try again.");
  }
  if (!response.ok) {
    throw new Error(`Google answered with status ${response.status}. Try again later.`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

interface DriveFile {
  id: string;
  name?: string;
  createdTime?: string;
}

/**
 * The spreadsheet Hay.chat created in this Google account (the oldest one if
 * there are several), or a new one with a starter "Requests" tab.
 *
 * Calls (all allowed with drive.file):
 *  - GET  drive/v3/files?q=appProperties has {…}   (search-files guide)
 *  - POST sheets/v4/spreadsheets                    (spreadsheets.create)
 *  - PATCH drive/v3/files/{id} { appProperties }    (files.update)
 */
export async function findOrCreateSpreadsheet(
  token: string,
  fetchImpl: Fetch = fetch,
): Promise<{ id: string; created: boolean }> {
  const q =
    `appProperties has { key='${MARKER_KEY}' and value='${MARKER_VALUE}' } and ` +
    "mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false";
  const url =
    `${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&spaces=drive&pageSize=20` +
    `&fields=${encodeURIComponent("files(id,name,createdTime)")}`;
  const found = ((await google(fetchImpl, token, url)) as { files?: DriveFile[] } | null)?.files ?? [];
  if (found.length) {
    const oldest = [...found].sort((a, b) =>
      String(a.createdTime ?? "").localeCompare(String(b.createdTime ?? "")),
    )[0];
    return { id: oldest.id, created: false };
  }

  const created = (await google(fetchImpl, token, SHEETS_API, {
    method: "POST",
    body: {
      properties: { title: NEW_SPREADSHEET_TITLE },
      sheets: [
        {
          properties: { title: STARTER_TAB, gridProperties: { frozenRowCount: 1 } },
          data: [
            {
              startRow: 0,
              startColumn: 0,
              rowData: [
                { values: STARTER_COLUMNS.map((c) => ({ userEnteredValue: { stringValue: c } })) },
              ],
            },
          ],
        },
      ],
    },
  })) as { spreadsheetId?: string } | null;
  const id = created?.spreadsheetId;
  if (!id) throw new Error("Google did not return the new spreadsheet. Try again.");

  await google(fetchImpl, token, `${DRIVE_FILES_API}/${encodeURIComponent(id)}?fields=id`, {
    method: "PATCH",
    body: { appProperties: { [MARKER_KEY]: MARKER_VALUE } },
  });
  return { id, created: true };
}

/**
 * Connection test: the spreadsheet opens and every tab named in the settings is
 * in it. Returns the spreadsheet's title, or throws a message the merchant can act on.
 */
export async function checkSpreadsheet(
  token: string,
  spreadsheetId: string,
  tabs: string[],
  fetchImpl: Fetch = fetch,
): Promise<string> {
  const url =
    `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}` +
    `?fields=${encodeURIComponent("properties.title,sheets.properties.title")}`;
  const sheet = (await google(fetchImpl, token, url)) as {
    properties?: { title?: string };
    sheets?: Array<{ properties?: { title?: string } }>;
  } | null;
  const title = sheet?.properties?.title ?? spreadsheetId;
  const existing = new Set(
    (sheet?.sheets ?? []).map((s) => String(s.properties?.title ?? "").trim().toLowerCase()),
  );
  const missing = [...new Set(tabs)].filter((t) => !existing.has(t.toLowerCase()));
  if (missing.length) {
    throw new Error(
      `The spreadsheet "${title}" has no tab called ${missing.map((t) => `"${t}"`).join(", ")}. ` +
        "Add the tab (right-click a tab in your own spreadsheet → Copy to → Existing spreadsheet), " +
        "or fix the name in the settings.",
    );
  }
  return title;
}
