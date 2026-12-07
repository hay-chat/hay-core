/**
 * The Loggi connection: Hay.chat's integrator credentials plus the merchant's
 * integration code.
 *
 * Loggi tells integrators never to collect a merchant's own client_id and
 * client_secret. Hay.chat authenticates with its own integrator credentials
 * (OAuth2 client credentials, POST /v2/oauth2/token, set on the server as
 * LOGGI_CLIENT_ID / LOGGI_CLIENT_SECRET), and the merchant gives only the
 * integration code Loggi issues them. The handshake POST
 * /v1/integrator/activate?integration_code=…&active=true links the two and
 * returns the merchant's companyId.
 *
 * @see https://docs.api.loggi.com/reference/authenticatev2
 * @see https://docs.api.loggi.com/reference/createintegratorcompany
 */

export const API_HOST = "https://api.loggi.com";
const TIMEOUT_MS = 15000;

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

function text(config: ConfigReader, key: string): string {
  const value = config.getOptional<unknown>(key);
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim();
}

export interface LoggiSettings {
  clientId: string;
  clientSecret: string;
  integrationCode: string;
}

export function readSettings(config: ConfigReader): LoggiSettings {
  return {
    clientId: text(config, "clientId"),
    clientSecret: text(config, "clientSecret"),
    integrationCode: text(config, "integrationCode"),
  };
}

/** The ship-from CEP as 8 digits, "" when empty, or null when it is not a CEP. */
export function readOriginCep(config: ConfigReader): string | null {
  const raw = text(config, "originCep");
  if (!raw) return "";
  const digits = raw.replace(/[\s.\-]/g, "");
  return /^\d{8}$/.test(digits) && !/^0{8}$/.test(digits) ? digits : null;
}

/** Env for the MCP server. */
export function mcpEnv(config: ConfigReader): Record<string, string> {
  const settings = readSettings(config);
  const env: Record<string, string> = {
    LOGGI_CLIENT_ID: settings.clientId,
    LOGGI_CLIENT_SECRET: settings.clientSecret,
    LOGGI_INTEGRATION_CODE: settings.integrationCode,
  };
  const origin = readOriginCep(config);
  if (origin) env.LOGGI_ORIGIN_CEP = origin;
  const optional: Array<[string, string]> = [
    ["originStreet", "LOGGI_ORIGIN_STREET"],
    ["originCity", "LOGGI_ORIGIN_CITY"],
    ["originState", "LOGGI_ORIGIN_STATE"],
    ["staleTrackingDomesticDays", "STALE_TRACKING_DOMESTIC_DAYS"],
  ];
  for (const [key, name] of optional) {
    const value = text(config, key);
    if (value) env[name] = value;
  }
  return env;
}

async function post(url: string, body?: unknown, token?: string): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error("Could not reach Loggi. Try again in a moment.");
  }
}

function statusError(status: number): Error {
  if (status === 429) return new Error("Loggi is limiting requests. Wait a minute and try again.");
  return new Error(`Loggi answered with status ${status}. Try again in a moment.`);
}

/**
 * Connection test: get an access token with Hay.chat's integrator credentials,
 * then run the integrator handshake with the merchant's code. Returns the
 * merchant's Loggi companyId; throws a message for the merchant otherwise.
 * The token is used once here and never logged.
 */
export async function verifyConnection(settings: LoggiSettings): Promise<string> {
  if (!settings.integrationCode) {
    throw new Error("Enter the integration code Loggi gave you for Hay.chat.");
  }
  if (!settings.clientId || !settings.clientSecret) {
    throw new Error(
      "This Hay.chat installation has no Loggi integrator credentials yet. Ask your Hay.chat " +
        "administrator to set LOGGI_CLIENT_ID and LOGGI_CLIENT_SECRET.",
    );
  }

  const tokenRes = await post(`${API_HOST}/v2/oauth2/token`, {
    client_id: settings.clientId,
    client_secret: settings.clientSecret,
  });
  if ([400, 401, 403].includes(tokenRes.status)) {
    throw new Error(
      "Loggi rejected Hay.chat's integrator credentials. Ask your Hay.chat administrator to " +
        "check LOGGI_CLIENT_ID and LOGGI_CLIENT_SECRET.",
    );
  }
  if (!tokenRes.ok) throw statusError(tokenRes.status);
  const tokenBody = (await tokenRes.json().catch(() => null)) as { idToken?: unknown } | null;
  const token = typeof tokenBody?.idToken === "string" ? tokenBody.idToken.trim() : "";
  if (!token) throw new Error("Loggi did not return an access token. Try again in a moment.");

  const query = new URLSearchParams({ integration_code: settings.integrationCode, active: "true" });
  const activateRes = await post(`${API_HOST}/v1/integrator/activate?${query}`, undefined, token);
  if (activateRes.status === 400 || activateRes.status === 404) {
    throw new Error(
      "Loggi did not recognise the integration code. Copy it again from Loggi, or ask Loggi " +
        "support for the integration code for Hay.chat.",
    );
  }
  if (activateRes.status === 401 || activateRes.status === 403) {
    throw new Error(
      "Loggi refused to link this account to Hay.chat. Check the integration code with Loggi " +
        "support.",
    );
  }
  if (!activateRes.ok) throw statusError(activateRes.status);
  const activateBody = (await activateRes.json().catch(() => null)) as {
    companyId?: unknown;
  } | null;
  const companyId = activateBody?.companyId;
  if ((typeof companyId !== "number" && typeof companyId !== "string") || !String(companyId)) {
    throw new Error("Loggi did not return your company id. Try again in a moment.");
  }
  return String(companyId);
}
