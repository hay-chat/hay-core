import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import crypto from "crypto";
import fs from "fs";
import path from "path";

/**
 * D1: a widget's customerExternalId links a customer only when the store's
 * server signed it with the organization's identity secret.
 */

let storedCipherText: string | null = null;
let requireExpiring = false;
const getOne = jest.fn(async () =>
  storedCipherText === null
    ? null
    : {
        identitySecret: storedCipherText,
        organization: { settings: { webchatRequireExpiringIdentity: requireExpiring } },
      },
);
const queryBuilder = {
  leftJoin: () => queryBuilder,
  select: () => queryBuilder,
  addSelect: () => queryBuilder,
  where: () => queryBuilder,
  getOne,
};
jest.mock("@server/database/data-source", () => ({
  AppDataSource: { getRepository: () => ({ createQueryBuilder: () => queryBuilder }) },
}));

const mockUpdate = jest.fn(async (_orgId: string, data: { identitySecret?: string | null }) => {
  storedCipherText = data.identitySecret ?? null;
  return {};
});
jest.mock("@server/repositories/webchat-settings.repository", () => ({
  webchatSettingsRepository: { update: mockUpdate },
}));

const mockDecrypt = jest.fn((cipherText: string) => cipherText.replace(/^enc:/, ""));
jest.mock("@server/lib/auth/utils/encryption", () => ({
  encryptValue: (text: string) => `enc:${text}`,
  decryptValue: mockDecrypt,
}));

import {
  signCustomerExternalId,
  signExpiringCustomerExternalId,
  checkCustomerIdentity,
  revealIdentitySecret,
  rotateIdentitySecret,
  verifiedCustomerExternalId,
  IDENTITY_MAX_LIFETIME_SECONDS,
} from "@server/services/webchat/webchat-identity.service";

// The same file is checked by packages/server-sdk, so both sides agree.
const vectors: {
  secret: string;
  cases: Array<{
    customerExternalId: string;
    customerExternalIdExpiresAt: number;
    customerExternalIdSignature: string;
  }>;
} = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "../../../../packages/server-sdk/tests/identity-vectors.json"),
    "utf8",
  ),
);

const ORG_ID = "org-identity";
const NOW = 1_800_000_000;
const check = (
  secret: string,
  claim: Parameters<typeof checkCustomerIdentity>[1],
  requireExpiringForm = false,
  nowSeconds = NOW,
) => checkCustomerIdentity(secret, claim, { requireExpiring: requireExpiringForm, nowSeconds });
const expiring = (secret: string, customerExternalId: string, expiresAt: number) => ({
  customerExternalId,
  expiresAt,
  signature: signExpiringCustomerExternalId(secret, customerExternalId, expiresAt),
});
const legacy = (secret: string, customerExternalId: string) => ({
  customerExternalId,
  signature: signCustomerExternalId(secret, customerExternalId),
});

describe("expiring customer identity", () => {
  it("is HMAC-SHA256 of `${expiresAt}\\n${id}` under a key derived from the secret", () => {
    const key = crypto.createHmac("sha256", "hay-webchat-identity-v2").update("s3cret").digest();
    const expected = crypto
      .createHmac("sha256", key)
      .update("1800003600\nana@shop.com")
      .digest("hex");
    expect(signExpiringCustomerExternalId("s3cret", "ana@shop.com", 1800003600)).toBe(expected);
  });

  it.each(vectors.cases)("matches the shared vector for %j", (vector) => {
    expect(
      signExpiringCustomerExternalId(
        vectors.secret,
        vector.customerExternalId,
        vector.customerExternalIdExpiresAt,
      ),
    ).toBe(vector.customerExternalIdSignature);
  });

  it("accepts a signature that has not expired, in either hex case", () => {
    const claim = expiring("s3cret", "42", NOW + 3600);
    expect(check("s3cret", claim)).toEqual({ valid: true, form: "expiring" });
    expect(check("s3cret", { ...claim, signature: claim.signature.toUpperCase() })).toEqual({
      valid: true,
      form: "expiring",
    });
    expect(check("s3cret", claim, true)).toEqual({ valid: true, form: "expiring" });
  });

  it("refuses an expired signature, allowing 60 seconds of clock skew", () => {
    expect(check("s3cret", expiring("s3cret", "42", NOW - 60))).toEqual({
      valid: true,
      form: "expiring",
    });
    expect(check("s3cret", expiring("s3cret", "42", NOW - 61))).toEqual({
      valid: false,
      reason: "expired",
    });
  });

  it("refuses an expiry more than 24 hours ahead (plus the skew)", () => {
    const latest = NOW + IDENTITY_MAX_LIFETIME_SECONDS + 60;
    expect(check("s3cret", expiring("s3cret", "42", latest)).valid).toBe(true);
    expect(check("s3cret", expiring("s3cret", "42", latest + 1))).toEqual({
      valid: false,
      reason: "expires_too_late",
    });
    expect(check("s3cret", expiring("s3cret", "42", NOW + 10 * 365 * 86400)).valid).toBe(false);
  });

  it("refuses a tampered id, a tampered expiry and the wrong secret", () => {
    const claim = expiring("s3cret", "42", NOW + 3600);
    const refused = { valid: false, reason: "bad_signature" };
    expect(check("s3cret", { ...claim, customerExternalId: "43" })).toEqual(refused);
    expect(check("s3cret", { ...claim, expiresAt: NOW + 7200 })).toEqual(refused);
    expect(check("other", claim)).toEqual(refused);
    expect(check("s3cret", { ...claim, signature: claim.signature.slice(2) })).toEqual(refused);
    expect(check("s3cret", { ...claim, signature: "zz" + claim.signature.slice(2) })).toEqual(
      refused,
    );
  });

  it("refuses an expiry that is not a positive whole number of seconds", () => {
    for (const expiresAt of [0, -1, NOW + 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const signature = signExpiringCustomerExternalId("s3cret", "42", expiresAt);
      expect(check("s3cret", { customerExternalId: "42", expiresAt, signature }).valid).toBe(false);
    }
  });

  it.each([
    "a\nb",
    "1800003600\n42",
    "ana|shop.com:42",
    "José 🚀 客户",
    " leading and trailing ",
    "hay-webchat-identity-v2",
  ])("keeps the id whole whatever it contains: %j", (id) => {
    const claim = expiring("s3cret", id, NOW + 3600);
    expect(check("s3cret", claim).valid).toBe(true);
    expect(check("s3cret", { ...claim, customerExternalId: id + "x" }).valid).toBe(false);
  });

  it("an expiry cannot borrow digits from the id, or the id from the expiry", () => {
    // `${18}\n${"00003600\n42"}` and `${1800003600}\n${"42"}` are different strings.
    const claim = expiring("s3cret", "42", 1800003600);
    expect(
      check("s3cret", { ...claim, expiresAt: 18, customerExternalId: "00003600\n42" }, false, 10),
    ).toEqual({ valid: false, reason: "bad_signature" });
    const shifted = expiring("s3cret", "3600\n42", 180000);
    expect(shifted.signature).not.toBe(claim.signature);
  });
});

describe("legacy (non-expiring) customer identity", () => {
  it("is the hex HMAC-SHA256 of the id", () => {
    const expected = crypto.createHmac("sha256", "s3cret").update("ana@shop.com").digest("hex");
    expect(signCustomerExternalId("s3cret", "ana@shop.com")).toBe(expected);
  });

  it("is accepted while the organization does not require an expiry", () => {
    expect(check("s3cret", legacy("s3cret", "42"))).toEqual({ valid: true, form: "legacy" });
    expect(check("s3cret", legacy("s3cret", "43"), false).valid).toBe(true);
    expect(check("s3cret", { ...legacy("s3cret", "42"), customerExternalId: "43" })).toEqual({
      valid: false,
      reason: "bad_signature",
    });
    expect(check("other", legacy("s3cret", "42")).valid).toBe(false);
  });

  it("is refused once the organization requires an expiry", () => {
    expect(check("s3cret", legacy("s3cret", "42"), true)).toEqual({
      valid: false,
      reason: "legacy_refused",
    });
  });

  it("never verifies as the expiring form, and the other way round", () => {
    // A store that once signed this odd id the old way gave nobody an expiring identity.
    const odd = `${NOW + 3600}\n42`;
    expect(
      check("s3cret", {
        customerExternalId: "42",
        expiresAt: NOW + 3600,
        signature: signCustomerExternalId("s3cret", odd),
      }).valid,
    ).toBe(false);
    expect(
      check("s3cret", {
        customerExternalId: odd,
        signature: signExpiringCustomerExternalId("s3cret", "42", NOW + 3600),
      }).valid,
    ).toBe(false);
    // Nor does an old-form signature reveal the key the expiring form uses.
    const derivedKey = crypto
      .createHmac("sha256", "hay-webchat-identity-v2")
      .update("s3cret")
      .digest("hex");
    expect(signCustomerExternalId("s3cret", "hay-webchat-identity-v2")).not.toBe(derivedKey);
  });

  it("refuses a missing id or signature", () => {
    expect(check("s3cret", { signature: "a".repeat(64) })).toEqual({
      valid: false,
      reason: "missing",
    });
    expect(check("s3cret", { customerExternalId: "42" })).toEqual({
      valid: false,
      reason: "missing",
    });
  });
});

describe("identity secret", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedCipherText = null;
    requireExpiring = false;
  });

  it("is created encrypted on first reveal and the same afterwards", async () => {
    const secret = await revealIdentitySecret(ORG_ID);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(storedCipherText).toBe(`enc:${secret}`);
    expect(await revealIdentitySecret(ORG_ID)).toBe(secret);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it("rotating replaces it, so the old signature stops linking", async () => {
    const before = await revealIdentitySecret(ORG_ID);
    const signature = signCustomerExternalId(before, "ana@shop.com");
    const claim = { customerExternalId: "ana@shop.com", signature };
    expect(await verifiedCustomerExternalId(ORG_ID, claim)).toBe("ana@shop.com");

    const after = await rotateIdentitySecret(ORG_ID);

    expect(after).not.toBe(before);
    expect(await verifiedCustomerExternalId(ORG_ID, claim)).toBeNull();
    expect(await verifiedCustomerExternalId(ORG_ID, legacy(after, "ana@shop.com"))).toBe(
      "ana@shop.com",
    );
  });

  it("decrypts once per stored secret, not on every widget create", async () => {
    storedCipherText = "enc:cached-secret";
    const claim = legacy("cached-secret", "7");
    await verifiedCustomerExternalId("org-cache", claim);
    await verifiedCustomerExternalId("org-cache", claim);
    expect(mockDecrypt).toHaveBeenCalledTimes(1);
  });
});

describe("verifiedCustomerExternalId", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedCipherText = "enc:org-secret";
    requireExpiring = false;
  });

  it("links nothing without an id or a signature, and does not read the secret", async () => {
    expect(await verifiedCustomerExternalId(ORG_ID, { signature: "a".repeat(64) })).toBeNull();
    expect(await verifiedCustomerExternalId(ORG_ID, { customerExternalId: "ana" })).toBeNull();
    expect(getOne).not.toHaveBeenCalled();
  });

  it("links nothing while the organization has no secret", async () => {
    storedCipherText = null;
    expect(await verifiedCustomerExternalId(ORG_ID, legacy("org-secret", "ana"))).toBeNull();
  });

  it("refuses an id signed for someone else", async () => {
    const claim = { ...legacy("org-secret", "bob@shop.com"), customerExternalId: "ana@shop.com" };
    expect(await verifiedCustomerExternalId(ORG_ID, claim)).toBeNull();
  });

  it("links an expiring signature until it expires", async () => {
    const soon = Math.floor(Date.now() / 1000) + 3600;
    expect(await verifiedCustomerExternalId(ORG_ID, expiring("org-secret", "ana", soon))).toBe(
      "ana",
    );
    const past = Math.floor(Date.now() / 1000) - 3600;
    expect(
      await verifiedCustomerExternalId(ORG_ID, expiring("org-secret", "ana", past)),
    ).toBeNull();
  });

  it("follows the organization's switch for the legacy form", async () => {
    const soon = Math.floor(Date.now() / 1000) + 3600;
    expect(await verifiedCustomerExternalId(ORG_ID, legacy("org-secret", "ana"))).toBe("ana");

    requireExpiring = true;

    expect(await verifiedCustomerExternalId(ORG_ID, legacy("org-secret", "ana"))).toBeNull();
    expect(await verifiedCustomerExternalId(ORG_ID, expiring("org-secret", "ana", soon))).toBe(
      "ana",
    );
  });
});
