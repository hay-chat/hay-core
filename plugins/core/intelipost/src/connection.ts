/**
 * The merchant's Intelipost settings: the API key and the ship-from CEP.
 *
 * Each merchant connects their own Intelipost account (there is no Hay.chat-wide
 * app): Intelipost authenticates every request with the account's key in an
 * `api-key` header. Intelipost support issues the key.
 *
 * @see https://docs.intelipost.com.br/docs/tms-embarcador/ZG9jOjMwNzcxNTMy-api-endpoint-e-autenticacao
 */

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

function text(config: ConfigReader, key: string): string {
  const value = config.getOptional<unknown>(key);
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim();
}

/** The API key, without an "api-key:" prefix people sometimes copy with it. */
export function readApiKey(config: ConfigReader): string {
  return text(config, "apiKey").replace(/^api[-_ ]?key\s*:?\s*/i, "");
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
  const env: Record<string, string> = { INTELIPOST_API_KEY: readApiKey(config) };
  const origin = readOriginCep(config);
  if (origin) env.INTELIPOST_ORIGIN_CEP = origin;
  const staleDays = text(config, "staleTrackingDays");
  if (staleDays) env.STALE_TRACKING_DOMESTIC_DAYS = staleDays;
  return env;
}
