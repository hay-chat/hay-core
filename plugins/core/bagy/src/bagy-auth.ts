/**
 * Bagy access keys.
 *
 * Bagy's flow (https://developers.bagy.com.br/, sections "Autorizando seu
 * Aplicativo" and "Autorização"):
 *  1. The merchant installs the Hay.chat app in their store admin
 *     (Meus aplicativos). The app's page (Acessar) then shows a `code`, unique per store.
 *  2. POST {api_address}/auth with consumer_key, consumer_secret and code
 *     (form-encoded) returns access_token, refresh_token, their expiry dates,
 *     api_host and store_id (about 3 hours and 30 days in the docs' example).
 *  3. GET {api_address}/auth?refresh_token=… issues a new access token.
 *
 * `api_address` is the store's own address + "/web_api"; every store has its
 * own host. The worker keeps the tokens in `ctx.state` (encrypted at rest by
 * core), keyed to the store address and code, so a restart reuses or
 * refreshes them instead of spending the code again.
 *
 * Step 2 sends Hay.chat's partner consumer_secret, shared by every store, to
 * the store's API host. A host the merchant types could be their own server
 * (a custom domain is DNS they control), so the secret only ever goes to a
 * host the platform runs: a store address under BAGY_HOST_SUFFIX (Bagy stores
 * run on LWSA's commerce platform; the docs' examples use
 * bagyparceiros.commercesuite.com.br and <store id>.commercesuite.com.br). The
 * manifest's egress rule enforces the same suffix in core's proxy.
 */

import { createHash } from "node:crypto";
import type { HayGlobalContext } from "@hay/plugin-sdk";

/** The worker's persisted key/value store (`state` capability). */
export type BagyState = NonNullable<HayGlobalContext["state"]>;

export interface BagyTokens {
  apiAddress: string;
  accessToken: string;
  refreshToken: string | null;
  /** ISO time; null when Bagy did not say. */
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  storeId: string | null;
  /** Which store address + code these tokens came from. */
  fingerprint: string;
}

export interface BagyStoreInfo {
  id?: string;
  name?: string;
}

const STATE_KEY = "tokens";
/** Hosts the platform runs for Bagy stores (e.g. https://bagyparceiros.commercesuite.com.br/web_api in Bagy's docs). */
export const BAGY_HOST_SUFFIX = ".commercesuite.com.br";
const TIMEOUT_MS = 20_000;
/** Refresh an access token this close to its stated expiry. */
const ACCESS_MARGIN_MS = 10 * 60 * 1000;
const MAX_STATE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Bagy's own error codes on POST /auth. */
const AUTH_ERRORS: Record<number, string> = {
  1000: "the store is active but its access key expired",
  1001: "the store is blocked",
  1002: "the store is inactive",
  1003: "the store is cancelled",
  1099: "Bagy gave no reason",
};

export class BagyAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BagyAuthError";
  }
}

/**
 * "minhaloja.com.br", "https://www.minhaloja.com.br/" or
 * "https://www.minhaloja.com.br/web_api" → "https://www.minhaloja.com.br/web_api".
 * Null when the value is not a usable https address.
 */
export function normalizeApiAddress(raw: string | undefined | null): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".")) {
    return null;
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/web_api$/i, "");
  return `https://${url.host.toLowerCase()}${path}/web_api`;
}

/** True when the API address is on a host Bagy runs (see BAGY_HOST_SUFFIX). */
export function isBagyHosted(apiAddress: string): boolean {
  try {
    const url = new URL(apiAddress);
    return url.protocol === "https:" && !url.port && url.hostname.endsWith(BAGY_HOST_SUFFIX);
  } catch {
    return false;
  }
}

/** Bagy dates ("2026-12-07 14:58:21") carry no zone; they are Brasília time (UTC-3). */
export function bagyDateToIso(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || value.startsWith("0000-00-00")) return null;
  const ms = Date.parse(`${value.trim().replace(" ", "T")}-03:00`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function tokenFingerprint(apiAddress: string, code: string): string {
  return createHash("sha256").update(`${apiAddress}\n${code.trim()}`).digest("hex");
}

interface AuthResponse {
  access_token?: string;
  refresh_token?: string;
  date_expiration_access_token?: string;
  date_expiration_refresh_token?: string;
  store_id?: string | number;
  code?: string | number;
  message?: string;
  causes?: unknown;
}

async function readJson(res: Response): Promise<AuthResponse | null> {
  const text = await res.text().catch(() => "");
  try {
    return text ? (JSON.parse(text) as AuthResponse) : null;
  } catch {
    return null;
  }
}

function authFailure(status: number, body: AuthResponse | null, action: string): BagyAuthError {
  const bagyCode = Number(body?.code);
  const reason = AUTH_ERRORS[bagyCode];
  if (reason) {
    return new BagyAuthError(`Bagy refused to ${action}: ${reason} (error ${bagyCode}).`, status);
  }
  if (status === 404) {
    return new BagyAuthError(
      "Bagy's API was not found at this address. Use your store's platform address, e.g. " +
        `https://minhaloja${BAGY_HOST_SUFFIX} (or its …/web_api API address).`,
      status,
    );
  }
  if (status === 429) {
    return new BagyAuthError("Bagy is throttling requests. Try again in a minute.", status);
  }
  if (status >= 500) {
    return new BagyAuthError(`Bagy did not respond (HTTP ${status}). Try again shortly.`, status);
  }
  return new BagyAuthError(
    `Bagy refused to ${action} (HTTP ${status}). In your Bagy admin open Meus aplicativos → ` +
      "Hay.chat → Acessar, copy the code shown there and paste it again.",
    status,
  );
}

function toTokens(body: AuthResponse, apiAddress: string, fingerprint: string): BagyTokens {
  return {
    apiAddress,
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : null,
    accessExpiresAt: bagyDateToIso(body.date_expiration_access_token),
    refreshExpiresAt: bagyDateToIso(body.date_expiration_refresh_token),
    storeId: body.store_id === undefined || body.store_id === null ? null : String(body.store_id),
    fingerprint,
  };
}

/** POST {api}/auth: spend the store's code for a fresh pair of tokens. */
export async function exchangeCode(
  apiAddress: string,
  consumerKey: string,
  consumerSecret: string,
  code: string,
): Promise<BagyTokens> {
  if (!isBagyHosted(apiAddress)) {
    // Never send the partner secret anywhere but a Bagy-run host.
    throw new BagyAuthError(
      `Use your store's Bagy address, ending in ${BAGY_HOST_SUFFIX} (for example ` +
        `https://minhaloja${BAGY_HOST_SUFFIX}).`,
      400,
    );
  }
  const res = await fetch(`${apiAddress}/auth`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      consumer_key: consumerKey,
      consumer_secret: consumerSecret,
      code: code.trim(),
    }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson(res);
  if (!res.ok || !body?.access_token) {
    throw authFailure(res.status, body, "accept the authorization code");
  }
  return toTokens(body, apiAddress, tokenFingerprint(apiAddress, code));
}

/** GET {api}/auth?refresh_token=…: a new access token for the same store. */
export async function refreshTokens(current: BagyTokens): Promise<BagyTokens> {
  if (!current.refreshToken) {
    throw new BagyAuthError("No refresh token stored for this store.", 401);
  }
  const url = new URL(`${current.apiAddress}/auth`);
  url.searchParams.set("refresh_token", current.refreshToken);
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson(res);
  if (!res.ok || !body?.access_token) {
    throw authFailure(res.status, body, "renew the access key");
  }
  const next = toTokens(body, current.apiAddress, current.fingerprint);
  return {
    ...next,
    refreshToken: next.refreshToken ?? current.refreshToken,
    refreshExpiresAt: next.refreshExpiresAt ?? current.refreshExpiresAt,
    storeId: next.storeId ?? current.storeId,
  };
}

/** GET {api}/info: proves the token works and names the store. */
export async function fetchStoreInfo(tokens: BagyTokens): Promise<BagyStoreInfo> {
  const url = new URL(`${tokens.apiAddress}/info`);
  url.searchParams.set("access_token", tokens.accessToken);
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw authFailure(res.status, await readJson(res), "read the store");
  const body = (await res.json()) as { id?: string | number; name?: string };
  return {
    id: body.id === undefined ? undefined : String(body.id),
    name: typeof body.name === "string" ? body.name : undefined,
  };
}

const stillValid = (iso: string | null, marginMs: number, now: number) =>
  iso === null || Date.parse(iso) - marginMs > now;

export interface EnsureTokensInput {
  state: BagyState | undefined;
  apiAddress: string;
  code: string;
  consumerKey: string;
  consumerSecret: string;
  logger: { info: (msg: string, ctx?: Record<string, unknown>) => void };
  now?: number;
}

/**
 * Tokens ready to use: the stored ones while the access token is valid, else
 * refreshed, else a fresh exchange of the code (a new store address or code
 * always starts with an exchange). Whatever is used is saved back.
 */
export async function ensureTokens(input: EnsureTokensInput): Promise<BagyTokens> {
  const { state, apiAddress, code, consumerKey, consumerSecret, logger } = input;
  const now = input.now ?? Date.now();
  const fingerprint = tokenFingerprint(apiAddress, code);
  const stored = state ? await state.get<BagyTokens>(STATE_KEY) : null;

  let tokens: BagyTokens | null = null;
  if (stored && stored.fingerprint === fingerprint) {
    if (stillValid(stored.accessExpiresAt, ACCESS_MARGIN_MS, now)) return stored;
    if (stored.refreshToken && stillValid(stored.refreshExpiresAt, 0, now)) {
      try {
        tokens = await refreshTokens(stored);
        logger.info("Bagy access key renewed");
      } catch (error) {
        // Fall back to the code below; if that fails too, its error explains what to do.
        logger.info("Bagy refresh failed, exchanging the code again", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  if (!tokens) {
    tokens = await exchangeCode(apiAddress, consumerKey, consumerSecret, code);
    logger.info("Bagy authorization code exchanged", { storeId: tokens.storeId });
  }
  if (state) {
    const until = tokens.refreshExpiresAt ? Date.parse(tokens.refreshExpiresAt) - now : NaN;
    const ttlMs =
      Number.isFinite(until) && until > 0 ? Math.min(until, MAX_STATE_TTL_MS) : undefined;
    await state.set(STATE_KEY, tokens, ttlMs ? { ttlMs } : undefined);
  }
  return tokens;
}

export interface TokenKeeper {
  /** The tokens as last obtained; read synchronously by the MCP env function. */
  current: () => BagyTokens;
  stop: () => void;
}

/**
 * Keep the tokens fresh while the worker runs. The worker is the only place
 * that renews them, because only it can save them to `ctx.state`: if the MCP
 * server renewed in memory and Bagy rotated the refresh token, the stored one
 * would stop working and the store would disconnect at the next restart.
 * `renew` is ensureTokens with the connection settings: it refreshes (and
 * saves) only when the access token is about to expire.
 */
export function startTokenKeeper(
  initial: BagyTokens,
  renew: () => Promise<BagyTokens>,
  { intervalMs = 60_000, onError }: { intervalMs?: number; onError: (error: unknown) => void },
): TokenKeeper {
  let tokens = initial;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    renew()
      .then((next) => {
        tokens = next;
      })
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return { current: () => tokens, stop: () => clearInterval(timer) };
}
