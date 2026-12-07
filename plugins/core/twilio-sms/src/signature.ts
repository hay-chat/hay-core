import crypto from "node:crypto";

/**
 * Twilio webhook signatures (https://www.twilio.com/docs/usage/webhooks/webhooks-security),
 * computed the way twilio-node's `getExpectedTwilioSignature` / `validateRequest` do:
 *
 *   base64( HMAC-SHA1( authToken, url + Σ sorted(key) key + value ) )
 *
 * where `url` is the full URL configured in Twilio (query string included) and
 * the POST parameters are sorted by name; a repeated name contributes each of
 * its distinct values, sorted. The URL is tried as given, with and without the
 * scheme's default port, as twilio-node does.
 *
 * Only the default scheme is supported: the account Auth Token with HMAC-SHA1.
 * A request signed with a Webhooks shared key (it carries the
 * `X-Twilio-Webhooks-Signature-Settings` header) is refused.
 */

export const SIGNATURE_HEADER = "x-twilio-signature";
export const SIGNATURE_SETTINGS_HEADER = "x-twilio-webhooks-signature-settings";

export type FormParams = Map<string, string[]>;

/** Parse an `application/x-www-form-urlencoded` body, keeping repeated names. */
export function parseForm(raw: string): FormParams {
  const params: FormParams = new Map();
  for (const [key, value] of new URLSearchParams(raw)) {
    const values = params.get(key);
    if (values) values.push(value);
    else params.set(key, [value]);
  }
  return params;
}

/** The first value of `name`, or undefined. */
export function formValue(params: FormParams, name: string): string | undefined {
  return params.get(name)?.[0];
}

function signedData(url: string, params: FormParams): string {
  // Sorted by UTF-16 code units, as JavaScript's default sort (and twilio-node) does.
  const keys = [...params.keys()].sort();
  let data = url;
  for (const key of keys) {
    const values = [...new Set(params.get(key) ?? [])].sort();
    for (const value of values) data += key + value;
  }
  return data;
}

export function expectedSignature(authToken: string, url: string, params: FormParams): string {
  return crypto
    .createHmac("sha1", authToken)
    .update(Buffer.from(signedData(url, params), "utf-8"))
    .digest("base64");
}

/** `url` with and without the scheme's default port. */
function urlVariants(url: string): string[] {
  const match = /^(https?):\/\/([^/?#:]+)(:\d+)?(.*)$/i.exec(url);
  if (!match) return [url];
  const [, scheme, host, port, rest] = match;
  const defaultPort = scheme.toLowerCase() === "https" ? ":443" : ":80";
  const without = `${scheme}://${host}${rest}`;
  const withDefault = `${scheme}://${host}${port ?? defaultPort}${rest}`;
  return [...new Set([url, without, withDefault])];
}

/** Constant-time comparison of two base64 signatures (hashed to equal length first). */
function sameSignature(expected: string, received: string): boolean {
  const digest = (value: string) => crypto.createHash("sha256").update(value, "utf8").digest();
  return crypto.timingSafeEqual(digest(expected), digest(received));
}

/** True when `signature` is Twilio's signature of `params` posted to `url`. */
export function isValidSignature(
  authToken: string,
  signature: string,
  url: string,
  params: FormParams,
): boolean {
  if (!signature) return false;
  // Every variant is computed and compared, so timing does not reveal which matched.
  return urlVariants(url)
    .map((candidate) => sameSignature(expectedSignature(authToken, candidate, params), signature))
    .reduce((matched, match) => matched || match, false);
}
