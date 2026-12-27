/**
 * Webchat customer identity (D1).
 *
 * A widget may say which store customer the shopper is (`customerExternalId`)
 * so the conversation links to that customer's record and history. The id
 * comes from the shopper's browser, so on its own it proves nothing: the
 * store's server signs it with the organization's identity secret and the
 * widget passes the signature along. Only a valid signature links the
 * conversation; an unsigned or wrongly signed id gets a fresh anonymous
 * customer, like a visitor who sent no id.
 *
 * Expiring form (what stores should send): the id is signed together with an
 * expiry, sent as `customerExternalIdExpiresAt` (Unix seconds).
 *
 *   key       = HMAC-SHA256(key: "hay-webchat-identity-v2", message: identitySecret)
 *   signature = hex(HMAC-SHA256(key, `${expiresAt}\n${customerExternalId}`))
 *
 * `expiresAt` is written in decimal digits, so the first newline always ends
 * it and the rest is the id, whatever characters the id holds. The derived key
 * keeps the two forms apart: nothing signed in one form verifies in the other.
 *
 * Legacy form (no expiry, deprecated): hex(HMAC-SHA256(identitySecret, id)).
 * Accepted until the organization turns on "require expiring signatures"
 * (`settings.webchatRequireExpiringIdentity`).
 *
 * The secret is per organization, stored encrypted, generated the first time
 * an admin reveals it, and replaced on rotate (old signatures stop working).
 */

import crypto from "crypto";
import { AppDataSource } from "@server/database/data-source";
import { WebchatSettings } from "@server/database/entities/webchat-settings.entity";
import { webchatSettingsRepository } from "@server/repositories/webchat-settings.repository";
import { encryptValue, decryptValue } from "@server/lib/auth/utils/encryption";
import { createLogger } from "@server/lib/logger";

const logger = createLogger("webchat-identity");

const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;
const EXPIRING_KEY_LABEL = "hay-webchat-identity-v2";

/** The furthest ahead an expiry may be: nobody signs a ten-year identity. */
export const IDENTITY_MAX_LIFETIME_SECONDS = 24 * 60 * 60;
/** How far the store's clock and ours may disagree. */
export const IDENTITY_CLOCK_SKEW_SECONDS = 60;

/** What a widget sends to say who the shopper is. */
export interface CustomerIdentityClaim {
  customerExternalId?: string;
  signature?: string;
  /** Unix seconds. Present in the expiring form, absent in the legacy one. */
  expiresAt?: number;
}

export type CustomerIdentityCheck =
  | { valid: true; form: "expiring" | "legacy" }
  | {
      valid: false;
      reason: "missing" | "bad_signature" | "expired" | "expires_too_late" | "legacy_refused";
    };

/** Legacy form: hex HMAC-SHA256 of the id alone. Never expires. */
export function signCustomerExternalId(secret: string, customerExternalId: string): string {
  return crypto.createHmac("sha256", secret).update(customerExternalId, "utf8").digest("hex");
}

/** Expiring form: what the store's server (or @hay-chat/server-sdk) computes. */
export function signExpiringCustomerExternalId(
  secret: string,
  customerExternalId: string,
  expiresAt: number,
): string {
  const key = crypto.createHmac("sha256", EXPIRING_KEY_LABEL).update(secret, "utf8").digest();
  return crypto
    .createHmac("sha256", key)
    .update(`${expiresAt}\n${customerExternalId}`, "utf8")
    .digest("hex");
}

function sameSignature(expectedHex: string, signature: string): boolean {
  if (!SIGNATURE_PATTERN.test(signature)) return false;
  return crypto.timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(signature, "hex"));
}

/**
 * The one check of a customer identity claim. The signature is compared in
 * constant time before the expiry is looked at.
 */
export function checkCustomerIdentity(
  secret: string,
  claim: CustomerIdentityClaim,
  options: { requireExpiring: boolean; nowSeconds: number },
): CustomerIdentityCheck {
  const { customerExternalId, signature, expiresAt } = claim;
  if (!customerExternalId || !signature) return { valid: false, reason: "missing" };

  if (expiresAt === undefined) {
    if (options.requireExpiring) return { valid: false, reason: "legacy_refused" };
    return sameSignature(signCustomerExternalId(secret, customerExternalId), signature)
      ? { valid: true, form: "legacy" }
      : { valid: false, reason: "bad_signature" };
  }

  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    return { valid: false, reason: "bad_signature" };
  }
  const expected = signExpiringCustomerExternalId(secret, customerExternalId, expiresAt);
  if (!sameSignature(expected, signature)) return { valid: false, reason: "bad_signature" };
  if (expiresAt + IDENTITY_CLOCK_SKEW_SECONDS < options.nowSeconds) {
    return { valid: false, reason: "expired" };
  }
  const latest = options.nowSeconds + IDENTITY_MAX_LIFETIME_SECONDS + IDENTITY_CLOCK_SKEW_SECONDS;
  if (expiresAt > latest) return { valid: false, reason: "expires_too_late" };
  return { valid: true, form: "expiring" };
}

// Decrypting runs PBKDF2, too slow for every widget create. The ciphertext is
// re-read each time, so a rotation takes effect at once.
const decryptedSecrets = new Map<string, { cipherText: string; secret: string }>();

interface StoredIdentity {
  cipherText: string | null;
  requireExpiring: boolean;
}

async function storedIdentity(organizationId: string): Promise<StoredIdentity> {
  const row = await AppDataSource.getRepository(WebchatSettings)
    .createQueryBuilder("settings")
    .leftJoin("settings.organization", "organization")
    .select("settings.id")
    .addSelect("settings.identitySecret")
    .addSelect(["organization.id", "organization.settings"])
    .where("settings.organizationId = :organizationId", { organizationId })
    .getOne();
  return {
    cipherText: row?.identitySecret ?? null,
    requireExpiring: row?.organization?.settings?.webchatRequireExpiringIdentity === true,
  };
}

function decryptCached(organizationId: string, cipherText: string): string {
  const cached = decryptedSecrets.get(organizationId);
  if (cached?.cipherText === cipherText) return cached.secret;
  const secret = decryptValue(cipherText);
  if (decryptedSecrets.size > 5000) decryptedSecrets.clear();
  decryptedSecrets.set(organizationId, { cipherText, secret });
  return secret;
}

async function storeNewSecret(organizationId: string): Promise<string> {
  const secret = crypto.randomBytes(32).toString("hex");
  await webchatSettingsRepository.update(organizationId, { identitySecret: encryptValue(secret) });
  return secret;
}

/** The organization's identity secret, created on first use. Admins only. */
export async function revealIdentitySecret(organizationId: string): Promise<string> {
  const { cipherText } = await storedIdentity(organizationId);
  return cipherText ? decryptCached(organizationId, cipherText) : storeNewSecret(organizationId);
}

/** Replace the secret. Ids signed with the old one no longer link. */
export async function rotateIdentitySecret(organizationId: string): Promise<string> {
  return storeNewSecret(organizationId);
}

/**
 * The external id the widget may link, or null when the claim is missing,
 * unsigned, wrongly signed, expired, or the organization has no secret yet.
 * Every caller that treats a visitor as a known customer goes through here.
 */
export async function verifiedCustomerExternalId(
  organizationId: string,
  claim: CustomerIdentityClaim,
): Promise<string | null> {
  if (!claim.customerExternalId) return null;
  if (!claim.signature) {
    logger.info({ organizationId, reason: "missing" }, "Refused a customer identity claim");
    return null;
  }
  const { cipherText, requireExpiring } = await storedIdentity(organizationId);
  if (!cipherText) return null;
  const check = checkCustomerIdentity(decryptCached(organizationId, cipherText), claim, {
    requireExpiring,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!check.valid) {
    logger.info({ organizationId, reason: check.reason }, "Refused a customer identity claim");
    return null;
  }
  if (check.form === "legacy") {
    logger.debug({ organizationId }, "Accepted a legacy (non-expiring) customer identity");
  }
  return claim.customerExternalId;
}
