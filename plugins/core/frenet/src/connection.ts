/**
 * The merchant's Frenet settings: the API token and the ship-from CEP.
 *
 * Each merchant connects their own Frenet account (there is no Hay.chat-wide
 * app): Frenet authenticates every request with the account's token in a
 * `token` header. The token is in the Frenet panel (painel.frenet.com.br).
 *
 * @see https://docs.frenet.com.br/reference/getshippinginfo
 */

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

function text(config: ConfigReader, key: string): string {
  const value = config.getOptional<unknown>(key);
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim();
}

/** The token, without a "token:" or "Bearer " prefix people sometimes copy with it. */
export function readToken(config: ConfigReader): string {
  return text(config, "token").replace(/^(token\s*:?|bearer)\s*/i, "");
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
  const env: Record<string, string> = { FRENET_TOKEN: readToken(config) };
  const origin = readOriginCep(config);
  if (origin) env.FRENET_ORIGIN_CEP = origin;
  const staleDays = text(config, "staleTrackingDomesticDays");
  if (staleDays) env.STALE_TRACKING_DOMESTIC_DAYS = staleDays;
  return env;
}
