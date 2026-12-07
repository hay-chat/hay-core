import crypto from "crypto";

/**
 * Timing-safe string comparison for signature verification.
 */
export function timingSafeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Compare against self to maintain constant time, then return false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Clock skew a signed timestamp may have before the request is rejected. */
const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

/**
 * Verify a timestamped HMAC-SHA256 signature header:
 * `t=<unix seconds>,<signatureKey>=<hex>` where the signature is
 * `hex(hmacSha256(secret, "<t>." + rawBody))` (Stripe's `t=,v1=` scheme and
 * its lookalikes). Pairs may come in any order and unknown keys are ignored;
 * any entry under `signatureKey` that matches accepts the request. Returns
 * false for a missing or malformed header, and for a timestamp more than five
 * minutes from `now`.
 */
export function verifyTimestampedHmacSha256(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
  signatureKey = "v1",
  now: Date = new Date(),
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }

  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const pair of signatureHeader.split(",")) {
    const separator = pair.indexOf("=");
    if (separator === -1) {
      return false;
    }
    const key = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (key === "t") {
      if (timestamp !== undefined) {
        return false;
      }
      timestamp = value;
    } else if (key === signatureKey) {
      signatures.push(value);
    }
  }

  if (timestamp === undefined || !/^\d{1,12}$/.test(timestamp) || signatures.length === 0) {
    return false;
  }
  if (
    Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) > TIMESTAMP_TOLERANCE_SECONDS
  ) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();

  return signatures.some((signature) => {
    if (!/^[0-9a-fA-F]{64}$/.test(signature)) {
      return false;
    }
    return crypto.timingSafeEqual(Buffer.from(signature, "hex"), expected);
  });
}

/**
 * Verify an HMAC-SHA256 signature over the exact raw request bytes.
 *
 * Computes `hex(hmacSha256(secret, rawBody))` and timing-safe compares it
 * against the provided header value. The header may carry a `sha256=` prefix
 * (Meta/GitHub style), which is stripped before comparison. Returns false for
 * any missing/malformed input rather than throwing. `encoding` "base64" reads
 * the header as base64 instead (Shopify).
 */
export function verifyHmacSha256(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
  encoding: "hex" | "base64" = "hex",
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }

  const provided = signatureHeader.startsWith("sha256=")
    ? signatureHeader.slice("sha256=".length)
    : signatureHeader;

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest(encoding);

  return timingSafeCompare(provided, expected);
}
