/**
 * Guesty Open API access token, kept in plugin state.
 *
 * Guesty's flow (https://open-api-docs.guesty.com/docs/authentication):
 *   POST https://open-api.guesty.com/oauth2/token, form-encoded
 *   grant_type=client_credentials, scope=open-api, client_id, client_secret
 *   → { token_type: "Bearer", expires_in: 86400, access_token, scope }
 *
 * Guesty allows at most FIVE tokens per 24 hours per client ID and advises
 * fetching one a day and caching it. The plugin worker is spawned on demand
 * and idle-killed after a few minutes, so an in-memory cache would spend a
 * token on almost every conversation. The token is therefore kept in
 * `ctx.state` (encrypted at rest by core), keyed to a hash of the client ID
 * and secret, and renewed only within an hour of its expiry (Guesty's
 * token-management recipe suggests 30–60 minutes ahead).
 */

import { createHash } from "node:crypto";
import type { HayGlobalContext } from "@hay/plugin-sdk";

export const API_BASE = "https://open-api.guesty.com";
export const TOKEN_URL = `${API_BASE}/oauth2/token`;

export type GuestyState = NonNullable<HayGlobalContext["state"]>;

export interface GuestyToken {
  accessToken: string;
  /** ISO time Guesty said the token stops working. */
  expiresAt: string;
  /** Which client ID + secret the token belongs to. */
  fingerprint: string;
}

const STATE_KEY = "token";
const TIMEOUT_MS = 20_000;
/** Renew a stored token this close to its expiry. */
export const RENEW_MARGIN_MS = 60 * 60 * 1000;

export class GuestyAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GuestyAuthError";
  }
}

export function tokenFingerprint(clientId: string, clientSecret: string): string {
  return createHash("sha256").update(`${clientId.trim()}\n${clientSecret.trim()}`).digest("hex");
}

/** POST /oauth2/token: spends one of the five daily tokens. */
export async function requestToken(
  clientId: string,
  clientSecret: string,
  now: number = Date.now(),
): Promise<GuestyToken> {
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: "open-api",
        client_id: clientId.trim(),
        client_secret: clientSecret.trim(),
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new GuestyAuthError("Could not reach Guesty. Try again in a moment.", 0);
  }
  const body = (await res.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number | string;
  } | null;
  if (res.ok && body?.access_token) {
    const seconds = Number(body.expires_in) > 0 ? Number(body.expires_in) : 86_400;
    return {
      accessToken: body.access_token,
      expiresAt: new Date(now + seconds * 1000).toISOString(),
      fingerprint: tokenFingerprint(clientId, clientSecret),
    };
  }
  if (res.status === 429) {
    throw new GuestyAuthError(
      "Guesty refused a new access token: it allows five per day for each API key and this " +
        "key has used them. Try again tomorrow, or create a new API key in Guesty " +
        "(Integrations → Developer tools → OAuth applications) and paste it here.",
      429,
    );
  }
  if (res.status >= 500) {
    throw new GuestyAuthError(`Guesty did not respond (HTTP ${res.status}). Try again shortly.`, res.status);
  }
  throw new GuestyAuthError(
    "Guesty rejected the client ID or client secret. Copy both again from the API key in " +
      "Guesty; the secret is only shown once, so create a new key if you no longer have it.",
    res.status,
  );
}

export interface EnsureTokenInput {
  state: GuestyState | undefined;
  clientId: string;
  clientSecret: string;
  logger: { info: (msg: string, ctx?: Record<string, unknown>) => void };
  now?: number;
}

const inflight = new Map<string, Promise<GuestyToken>>();

/**
 * A token good for at least another hour: the stored one when it belongs to
 * these credentials, else a new one (saved back). Concurrent callers share
 * one request.
 */
export async function ensureToken(input: EnsureTokenInput): Promise<GuestyToken> {
  const { state, clientId, clientSecret, logger } = input;
  const now = input.now ?? Date.now();
  const fingerprint = tokenFingerprint(clientId, clientSecret);
  const stored = state ? await state.get<GuestyToken>(STATE_KEY) : null;
  if (
    stored &&
    stored.fingerprint === fingerprint &&
    Date.parse(stored.expiresAt) - RENEW_MARGIN_MS > now
  ) {
    return stored;
  }

  const pending = inflight.get(fingerprint);
  if (pending) return pending;
  const request = (async () => {
    const token = await requestToken(clientId, clientSecret, now);
    logger.info("Guesty access token issued", { expiresAt: token.expiresAt });
    if (state) {
      await state.set(STATE_KEY, token, { ttlMs: Math.max(Date.parse(token.expiresAt) - now, 1) });
    }
    return token;
  })();
  inflight.set(fingerprint, request);
  try {
    return await request;
  } finally {
    inflight.delete(fingerprint);
  }
}

/** Forget the stored token (Guesty rejected it). */
export async function forgetToken(state: GuestyState | undefined): Promise<void> {
  if (state) await state.delete(STATE_KEY);
}
