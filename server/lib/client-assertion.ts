/**
 * Application-only access tokens: `grant_type=client_credentials` authenticated
 * by a JWT the app signs with its own private key (RFC 7523 client assertion).
 * No refresh token exists; a new token is requested when one is about to expire.
 *
 * The private key is a JWK in a server env var. It never reaches a plugin worker
 * and is never part of a log line or an error message.
 */
import { createPrivateKey, randomUUID, type KeyObject } from "crypto";
import jwt from "jsonwebtoken";
import { safeFetch } from "@server/utils/ssrf";

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
/** Providers cap an assertion's life at a few minutes; it is used at once. */
const ASSERTION_LIFETIME_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 15_000;

export interface SigningKey {
  key: KeyObject;
  kid: string;
  alg: "RS256" | "ES256";
}

/**
 * Parse the private JWK held in `envName`. Returns null when the variable is
 * unset (the feature is not configured) and throws when it is set but unusable.
 */
export function readSigningKey(envName: string): SigningKey | null {
  const raw = process.env[envName]?.trim();
  if (!raw) return null;

  // The underlying errors quote their input, so they are replaced, never wrapped.
  const invalid = new Error(
    `${envName} is not a usable private key: it must be a private JWK (JSON) with "kid" and "alg" RS256 or ES256`,
  );
  try {
    const jwk = JSON.parse(raw) as Record<string, unknown>;
    const { kid, alg } = jwk;
    if (typeof kid !== "string" || !kid || (alg !== "RS256" && alg !== "ES256")) throw invalid;
    return { key: createPrivateKey({ key: jwk, format: "jwk" }), kid, alg };
  } catch {
    throw invalid;
  }
}

export function signClientAssertion(
  signingKey: SigningKey,
  clientId: string,
  tokenUrl: string,
): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: clientId,
      sub: clientId,
      aud: tokenUrl,
      iat: now,
      exp: now + ASSERTION_LIFETIME_SECONDS,
      jti: randomUUID(),
    },
    signingKey.key,
    { algorithm: signingKey.alg, keyid: signingKey.kid },
  );
}

export interface ApplicationToken {
  accessToken: string;
  /** Unix epoch seconds. */
  expiresAt: number;
  scope?: string;
}

export async function requestApplicationToken(params: {
  tokenUrl: string;
  clientId: string;
  signingKey: SigningKey;
}): Promise<ApplicationToken> {
  const { tokenUrl, clientId, signingKey } = params;
  const response = await safeFetch(tokenUrl, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: signClientAssertion(signingKey, clientId, tokenUrl),
    }).toString(),
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `Application token request failed: ${response.status} ${errorText.slice(0, 200)}`,
    );
  }
  const data = (await response.json()) as {
    access_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new Error("Application token response has no access_token");
  }
  // Without an expiry the token could never be renewed in time.
  if (typeof data.expires_in !== "number" || data.expires_in <= 0) {
    throw new Error("Application token response has no expires_in");
  }
  return {
    accessToken: data.access_token,
    expiresAt: Math.floor(Date.now() / 1000) + data.expires_in,
    scope: typeof data.scope === "string" ? data.scope : undefined,
  };
}

/**
 * Throws unless the provider accepts `accessToken` at `url`. Used before an
 * existing connection moves to application tokens: only a token issued for the
 * account behind `url` proves the organization connected that account.
 */
export async function assertTokenAccepted(
  url: string,
  header: string,
  accessToken: string,
): Promise<void> {
  const response = await safeFetch(url, {
    timeoutMs: REQUEST_TIMEOUT_MS,
    method: "GET",
    headers: { [header]: accessToken, Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(
      `The stored access token was refused (${response.status}); reconnect to continue`,
    );
  }
}
