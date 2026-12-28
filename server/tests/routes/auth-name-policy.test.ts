/**
 * Names typed at signup or on the profile are short and plain: they are echoed
 * in the subject and body of account emails.
 */
import "reflect-metadata";
import { describe, it, expect, jest } from "@jest/globals";

jest.mock("../../services/rate-limit.service", () => ({
  rateLimitService: {
    checkKeyRateLimit: async () => ({ limited: false }),
    checkIpRateLimit: async () => ({ limited: false }),
    checkEmailRateLimit: async () => ({ limited: false }),
    resetRateLimit: async () => undefined,
  },
}));
jest.mock("../../services/mfa.service", () => ({
  mfaService: { assertEnrolledIfRequired: async () => undefined },
}));

import { authRouter } from "../../routes/v1/auth";
import { personNameSchema } from "../../lib/auth/name-policy";
import type { Context } from "../../trpc/context";

const ORG_ID = "ac0e0000-0000-4000-8000-0000000000e1";

const ctx = (user: unknown = null): Context =>
  ({
    user,
    organizationId: user ? ORG_ID : null,
    req: { headers: {} },
    res: {},
    ipAddress: "203.0.113.7",
    userAgent: "jest",
  }) as unknown as Context;

const BAD_NAMES = [
  ["over 80 characters", "a".repeat(81)],
  ["with angle brackets", "Ann <b>"],
  ["with a line break", "Ann\nSmith"],
  ["with a control character", "Ann\u0085Smith"],
] as const;

describe("name policy", () => {
  it("accepts ordinary names and trims them", () => {
    for (const name of ["Zoë", "O'Brien-Smith Jr.", "山田 太郎", "عبد الله", "a".repeat(80), ""]) {
      expect(personNameSchema.parse(name)).toBe(name);
    }
    expect(personNameSchema.parse("  Ann  ")).toBe("Ann");
  });

  const register = (extra: Record<string, string>) =>
    authRouter.createCaller(ctx()).register({
      email: "name-policy@example.test",
      password: "CorrectHorse9!",
      confirmPassword: "CorrectHorse9!",
      ...extra,
    });

  it.each(BAD_NAMES)("signup refuses a name %s", async (_label, name) => {
    await expect(register({ firstName: name })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(register({ lastName: name })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("signup refuses an organization name over 120 characters", async () => {
    await expect(register({ organizationName: "a".repeat(121) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it.each(BAD_NAMES)("profile update refuses a name %s", async (_label, name) => {
    const caller = authRouter.createCaller(ctx({ id: ORG_ID }));
    await expect(caller.updateProfile({ firstName: name })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(caller.updateProfile({ lastName: name })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });
});
