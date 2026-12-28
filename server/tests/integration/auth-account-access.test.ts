/**
 * Account access: signup issues no session before email verification, signup
 * and email-change tokens are kept apart, auth codes are single-use and only
 * issued for allowlisted destinations, and only owners hand out the owner role.
 */
import "reflect-metadata";
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  jest,
} from "@jest/globals";
import * as crypto from "crypto";
import { In } from "typeorm";
import bcrypt from "bcrypt";

const mockSendTemplateEmail = jest.fn(async (..._args: unknown[]) => ({ success: true }));
jest.mock("../../services/email.service", () => ({
  emailService: {
    initialize: async () => undefined,
    sendTemplateEmail: (...args: unknown[]) => mockSendTemplateEmail(...args),
  },
  getOrganizationLocale: async () => "en",
}));
jest.mock("../../services/default-plugins.service", () => ({
  enableDefaultPlugins: async () => undefined,
}));
const mockLimited = { value: false };
const mockLimitedIpScopes = new Set<string>();
jest.mock("../../services/rate-limit.service", () => ({
  rateLimitService: {
    checkKeyRateLimit: async () => ({ limited: mockLimited.value }),
    checkIpRateLimit: async (_ip: string, _max: number, _window: number, o: { scope: string }) => ({
      limited: mockLimitedIpScopes.has(o.scope),
    }),
    checkEmailRateLimit: async () => ({ limited: false }),
    resetRateLimit: async () => undefined,
  },
}));
jest.mock("../../services/redis.service", () => ({
  redisService: { isConnected: () => false, getClient: () => null },
}));
jest.mock("../../config/env", () => {
  const actual = jest.requireActual("../../config/env") as { config: { internal: object } };
  return {
    ...actual,
    config: { ...actual.config, internal: { ...actual.config.internal, apiSecret: "s3cret" } },
  };
});

import { AppDataSource } from "../../database/data-source";
import { config } from "../../config/env";
import { User } from "../../entities/user.entity";
import { Organization } from "../../entities/organization.entity";
import { UserOrganization } from "../../entities/user-organization.entity";
import { Session } from "../../entities/session.entity";
import { AuthCode } from "../../entities/auth-code.entity";
import { AuthUser } from "../../lib/auth/AuthUser";
import { hashPassword, hashApiKey, generateSecureToken } from "../../lib/auth/utils/hashing";
import { authRouter } from "../../routes/v1/auth";
import { organizationsRouter } from "../../routes/v1/organizations";
import { invitationsRouter } from "../../routes/v1/invitations";
import { internalRouter } from "../../routes/v1/internal";
import { INTERNAL_SECRET_HEADER } from "../../trpc/middleware/internal";
import { createContext, type Context } from "../../trpc/context";

const DOMAIN = "account-access.test";
const ORG_ID = "ac0e0000-0000-4000-8000-000000000001";
const PASSWORD = "CorrectHorse9!";
const SECOND_PASSWORD = "AnotherHorse7?";

const publicCtx = (headers: Record<string, string> = {}): Context =>
  ({
    user: null,
    organizationId: null,
    req: { headers },
    res: {},
    ipAddress: "203.0.113.7",
    userAgent: "jest",
  }) as unknown as Context;

async function memberCtx(userId: string): Promise<Context> {
  const user = await AppDataSource.getRepository(User).findOneOrFail({ where: { id: userId } });
  const userOrganization = await AppDataSource.getRepository(UserOrganization).findOneOrFail({
    where: { userId, organizationId: ORG_ID },
    relations: { organization: true },
  });
  return {
    user: new AuthUser(user, "jwt", { organizationId: ORG_ID, userOrganization }),
    organizationId: ORG_ID,
    req: { headers: {} },
    res: {},
  } as unknown as Context;
}

async function createMember(local: string, role: "owner" | "admin" | "member"): Promise<User> {
  const users = AppDataSource.getRepository(User);
  const user = await users.save(
    users.create({
      email: `${local}@${DOMAIN}`,
      password: await hashPassword(PASSWORD),
      isActive: true,
      emailVerified: true,
      // Legacy column: must not grant anything without an organization membership.
      role: "owner",
    }),
  );
  const memberships = AppDataSource.getRepository(UserOrganization);
  await memberships.save(
    memberships.create({ userId: user.id, organizationId: ORG_ID, role, isActive: true }),
  );
  return user;
}

/** The token in the latest verification email (sent off the response path). */
async function lastVerificationToken(): Promise<string> {
  for (let i = 0; i < 50 && mockSendTemplateEmail.mock.calls.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const calls = mockSendTemplateEmail.mock.calls;
  const call = calls[calls.length - 1]?.[0] as { variables: { verificationUrl: string } };
  return new URL(call.variables.verificationUrl).searchParams.get("token")!;
}

async function cleanup() {
  const users = await AppDataSource.getRepository(User)
    .createQueryBuilder("u")
    .where("u.email LIKE :domain", { domain: `%@${DOMAIN}` })
    .getMany();
  const ids = users.map((u) => u.id);
  if (ids.length) {
    await AppDataSource.getRepository(Session).delete({ userId: In(ids) });
    await AppDataSource.getRepository(AuthCode).delete({ userId: In(ids) });
    const orgIds = users.map((u) => u.organizationId).filter((id): id is string => !!id);
    await AppDataSource.getRepository(UserOrganization).delete({ userId: In(ids) });
    await AppDataSource.getRepository(User).delete({ id: In(ids) });
    if (orgIds.length) await AppDataSource.getRepository(Organization).delete({ id: In(orgIds) });
  }
  await AppDataSource.getRepository(Organization).delete({ id: ORG_ID });
}

describe("account access", () => {
  let owner: User;
  let admin: User;
  let member: User;

  beforeAll(async () => {
    if (!AppDataSource.isInitialized) await AppDataSource.initialize();
    await AppDataSource.runMigrations();
    await cleanup();
    const orgs = AppDataSource.getRepository(Organization);
    await orgs.save(orgs.create({ id: ORG_ID, name: "Access Org", slug: "account-access-org" }));
    owner = await createMember("owner", "owner");
    admin = await createMember("admin", "admin");
    member = await createMember("member", "member");
  });

  beforeEach(() => {
    mockSendTemplateEmail.mockClear();
    mockLimited.value = false;
    process.env.CONNECT_ALLOWED_REDIRECT_ORIGINS = "https://billing.example.com";
  });

  afterAll(async () => {
    await cleanup();
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  });

  describe("platform-wide user administration", () => {
    it("is not exposed on the auth router", () => {
      const procedures = Object.keys(authRouter._def.procedures);
      expect(procedures).not.toContain("listUsers");
      expect(procedures).not.toContain("deactivateUser");
    });

    it("grants no scopes from the legacy user role without an organization membership", async () => {
      const user = await AppDataSource.getRepository(User).findOneOrFail({
        where: { id: owner.id },
      });
      const authUser = new AuthUser(user, "jwt");
      expect(authUser.hasScope("*", "*")).toBe(false);
      expect(authUser.getRole()).toBeUndefined();
    });
  });

  describe("signup", () => {
    it("creates the account, emails a verification link and issues no session", async () => {
      const email = `new-signup@${DOMAIN}`;
      const result = await authRouter.createCaller(publicCtx()).register({
        email,
        password: PASSWORD,
        confirmPassword: PASSWORD,
        organizationName: "New Signup Org",
      });

      expect(result).toEqual({
        success: true,
        emailVerificationRequired: true,
        message: expect.any(String),
      });
      expect(result).not.toHaveProperty("accessToken");

      const user = await AppDataSource.getRepository(User).findOneOrFail({ where: { email } });
      expect(user.emailVerified).toBe(false);
      expect(await AppDataSource.getRepository(Session).count({ where: { userId: user.id } })).toBe(
        0,
      );

      // Sign-in is refused until the link is used; the link then verifies the account.
      await expect(
        authRouter.createCaller(publicCtx()).login({ email, password: PASSWORD }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await authRouter
        .createCaller(publicCtx())
        .verifyEmail({ token: await lastVerificationToken(), password: PASSWORD });
      const login = await authRouter.createCaller(publicCtx()).login({ email, password: PASSWORD });
      expect(login).toMatchObject({ mfaRequired: false, accessToken: expect.any(String) });
    });

    it("answers an existing email like a new one, without a session or org", async () => {
      const orgsBefore = await AppDataSource.getRepository(UserOrganization).count({
        where: { userId: owner.id },
      });
      const result = await authRouter.createCaller(publicCtx()).register({
        email: owner.email,
        password: PASSWORD,
        confirmPassword: PASSWORD,
        organizationName: "Second Org",
      });

      expect(result).toEqual({
        success: true,
        emailVerificationRequired: true,
        message: expect.any(String),
      });
      expect(
        await AppDataSource.getRepository(Session).count({ where: { userId: owner.id } }),
      ).toBe(0);
      expect(
        await AppDataSource.getRepository(UserOrganization).count({ where: { userId: owner.id } }),
      ).toBe(orgsBefore);
      expect(mockSendTemplateEmail).not.toHaveBeenCalled();
    });

    it("lets the latest signup for an unverified address replace the pending one", async () => {
      const email = `pending-signup@${DOMAIN}`;
      const signUp = (password: string, organizationName: string) =>
        authRouter
          .createCaller(publicCtx())
          .register({ email, password, confirmPassword: password, organizationName });

      await signUp(PASSWORD, "First Pending Org");
      await lastVerificationToken();
      mockSendTemplateEmail.mockClear();
      await signUp(SECOND_PASSWORD, "Second Pending Org");
      const token = await lastVerificationToken();

      // The link alone is not enough: it takes the password of the pending signup.
      await expect(
        authRouter.createCaller(publicCtx()).verifyEmail({ token, password: PASSWORD }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await authRouter.createCaller(publicCtx()).verifyEmail({ token, password: SECOND_PASSWORD });

      await expect(
        authRouter.createCaller(publicCtx()).login({ email, password: PASSWORD }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(
        authRouter.createCaller(publicCtx()).login({ email, password: SECOND_PASSWORD }),
      ).resolves.toMatchObject({ accessToken: expect.any(String) });

      const user = await AppDataSource.getRepository(User).findOneOrFail({
        where: { email },
        relations: { organization: true },
      });
      expect(user.organization?.name).toBe("Second Pending Org");
    });

    it("does not rename a workspace that has other members", async () => {
      const user = await createMember("pending-shared", "member");
      const users = AppDataSource.getRepository(User);
      await users.update(user.id, { emailVerified: false, organizationId: ORG_ID });

      await authRouter.createCaller(publicCtx()).register({
        email: user.email,
        password: SECOND_PASSWORD,
        confirmPassword: SECOND_PASSWORD,
        organizationName: "Renamed Org",
      });
      await lastVerificationToken();

      const org = await AppDataSource.getRepository(Organization).findOneByOrFail({ id: ORG_ID });
      expect(org.name).toBe("Access Org");
    });

    it("is rate limited", async () => {
      mockLimited.value = true;
      await expect(
        authRouter.createCaller(publicCtx()).register({
          email: `limited@${DOMAIN}`,
          password: PASSWORD,
          confirmPassword: PASSWORD,
        }),
      ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("rejects passwords over 128 characters", async () => {
      const long = "a".repeat(129);
      await expect(
        authRouter.createCaller(publicCtx()).register({
          email: `long@${DOMAIN}`,
          password: long,
          confirmPassword: long,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("does not accept an email-change token as a signup verification", async () => {
      const token = crypto.randomBytes(32).toString("hex");
      await AppDataSource.getRepository(User).update(member.id, {
        pendingEmail: `changed@${DOMAIN}`,
        emailVerificationTokenHash: crypto.createHash("sha256").update(token).digest("hex"),
        emailVerificationExpiresAt: new Date(Date.now() + 60_000),
      });

      await expect(
        authRouter.createCaller(publicCtx()).verifyEmail({ token, password: PASSWORD }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await AppDataSource.getRepository(User).update(member.id, {
        pendingEmail: null,
        emailVerificationTokenHash: null,
        emailVerificationExpiresAt: null,
      });
    });
  });

  describe("passwords", () => {
    const NEW_PASSWORD = SECOND_PASSWORD;

    /** Ask to move the account to a new address and return the confirmation token. */
    async function requestEmailChange(userId: string, newEmail: string): Promise<string> {
      mockSendTemplateEmail.mockClear();
      await authRouter
        .createCaller(await memberCtx(userId))
        .updateEmail({ newEmail, currentPassword: PASSWORD });
      const [{ variables }] = mockSendTemplateEmail.mock.calls[0] as [
        { variables: { verificationUrl: string } },
      ];
      mockSendTemplateEmail.mockClear();
      return new URL(variables.verificationUrl).searchParams.get("token")!;
    }

    async function expectEmailChangeRefused(user: User, token: string) {
      await expect(
        authRouter.createCaller(publicCtx()).verifyEmailChange({ token }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const stored = await AppDataSource.getRepository(User).findOneByOrFail({ id: user.id });
      expect(stored.email).toBe(user.email);
      expect(stored.pendingEmail).toBeNull();
    }

    it("drops a pending email change when the password is changed", async () => {
      const user = await createMember("pw-change-email", "member");
      const token = await requestEmailChange(user.id, `moved-1@${DOMAIN}`);

      await authRouter
        .createCaller(await memberCtx(user.id))
        .changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

      await expectEmailChangeRefused(user, token);
    });

    it("drops a pending email change when the password is reset", async () => {
      const user = await createMember("pw-reset-email", "member");
      const token = await requestEmailChange(user.id, `moved-2@${DOMAIN}`);

      await authRouter.createCaller(publicCtx()).requestPasswordReset({ email: user.email });
      for (let i = 0; i < 50 && mockSendTemplateEmail.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const [{ variables }] = mockSendTemplateEmail.mock.calls[0] as [
        { variables: { resetLink: string } },
      ];
      await authRouter.createCaller(publicCtx()).resetPassword({
        token: new URL(variables.resetLink).searchParams.get("token")!,
        newPassword: NEW_PASSWORD,
      });

      await expectEmailChangeRefused(user, token);
    });

    it("drops a pending reset link when the email address changes", async () => {
      const user = await createMember("email-change-reset", "member");
      const token = await requestEmailChange(user.id, `moved-3@${DOMAIN}`);
      const users = AppDataSource.getRepository(User);
      await users.update(user.id, {
        passwordResetTokenHash: "reset-hash-for-old-address",
        passwordResetExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      await authRouter.createCaller(publicCtx()).verifyEmailChange({ token });

      const stored = await users.findOneByOrFail({ id: user.id });
      expect(stored.email).toBe(`moved-3@${DOMAIN}`);
      expect(stored.passwordResetTokenHash).toBeNull();
      expect(stored.passwordResetExpiresAt).toBeNull();
    });

    it.each(["requestPasswordReset", "resendSignupVerification"] as const)(
      "%s answers without waiting for the email to be sent",
      async (procedure) => {
        const user = await createMember(`slow-mail-${procedure.toLowerCase()}`, "member");
        if (procedure === "resendSignupVerification") {
          await AppDataSource.getRepository(User).update(user.id, { emailVerified: false });
        }
        let delivered: Promise<void> | undefined;
        mockSendTemplateEmail.mockImplementationOnce(async () => {
          delivered = new Promise((resolve) => setTimeout(resolve, 1500));
          await delivered;
          return { success: true };
        });

        const startedAt = Date.now();
        await authRouter.createCaller(publicCtx())[procedure]({ email: user.email });
        expect(Date.now() - startedAt).toBeLessThan(500);

        for (let i = 0; i < 50 && !delivered; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(delivered).toBeDefined();
        await delivered;
      },
    );

    it("refuses a signup password that misses the composition rules", async () => {
      await expect(
        authRouter.createCaller(publicCtx()).register({
          organizationName: "Weak Org",
          email: `weak@${DOMAIN}`,
          password: "alllowercase",
          confirmPassword: "alllowercase",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("refuses changing to the current password and accepts a new one", async () => {
      const user = await createMember("pw-change", "member");
      const caller = authRouter.createCaller(await memberCtx(user.id));
      await expect(
        caller.changePassword({ currentPassword: PASSWORD, newPassword: PASSWORD }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await expect(
        caller.changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      ).resolves.toBeTruthy();
    });

    it("drops a pending reset link when the password is changed", async () => {
      const user = await createMember("pw-change-reset", "member");
      const users = AppDataSource.getRepository(User);
      await users.update(user.id, {
        passwordResetTokenHash: "pending-reset-hash",
        passwordResetExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });
      await authRouter
        .createCaller(await memberCtx(user.id))
        .changePassword({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

      const stored = await users.findOneOrFail({ where: { id: user.id } });
      expect(stored.passwordResetTokenHash).toBeNull();
      expect(stored.passwordResetExpiresAt).toBeNull();
    });

    it("moves a bcrypt hash to argon2 on sign-in", async () => {
      const user = await createMember("pw-bcrypt", "member");
      const users = AppDataSource.getRepository(User);
      await users.update({ id: user.id }, { password: await bcrypt.hash(PASSWORD, 4) });

      await authRouter.createCaller(publicCtx()).login({ email: user.email, password: PASSWORD });

      const stored = await users.findOneOrFail({ where: { id: user.id } });
      expect(stored.password.startsWith("$argon2")).toBe(true);
      await expect(
        authRouter.createCaller(publicCtx()).login({ email: user.email, password: PASSWORD }),
      ).resolves.toBeTruthy();
    });

    it("answers invalid credentials for an unreadable stored hash", async () => {
      const user = await createMember("pw-unknown", "member");
      await AppDataSource.getRepository(User).update({ id: user.id }, { password: "not-a-hash" });

      await expect(
        authRouter.createCaller(publicCtx()).login({ email: user.email, password: PASSWORD }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });
  });

  describe("operator provisioning", () => {
    const internalCaller = (secret = "s3cret") =>
      internalRouter.createCaller(publicCtx({ [INTERNAL_SECRET_HEADER]: secret }));

    it("requires the internal secret", async () => {
      await expect(
        internalCaller("wrong").users.register({
          email: `operator@${DOMAIN}`,
          password: PASSWORD,
          organizationName: "Operator Org",
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("creates the account with a session and hands out verification tokens", async () => {
      const result = await internalCaller().users.register({
        email: `operator@${DOMAIN}`,
        password: PASSWORD,
        organizationName: "Operator Org",
      });
      expect(result.accessToken).toEqual(expect.any(String));
      expect(result.user.activeOrganizationId).toEqual(expect.any(String));
      expect(result.user.emailVerified).toBe(false);

      const { token } = await internalCaller().users.createEmailVerificationToken({
        userId: result.user.id,
      });
      await authRouter.createCaller(publicCtx()).verifyEmail({ token: token!, password: PASSWORD });
      const user = await AppDataSource.getRepository(User).findOneOrFail({
        where: { id: result.user.id },
      });
      expect(user.emailVerified).toBe(true);
    });

    it("can create an already verified account", async () => {
      const result = await internalCaller().users.register({
        email: `operator-verified@${DOMAIN}`,
        password: PASSWORD,
        organizationName: "Verified Org",
        emailVerified: true,
      });
      expect(result.user.emailVerified).toBe(true);
    });
  });

  describe("rate limits", () => {
    afterEach(() => mockLimitedIpScopes.clear());

    it("limits token refreshes by address", async () => {
      mockLimitedIpScopes.add("refresh-token");
      await expect(
        authRouter.createCaller(publicCtx()).refreshToken({ refreshToken: "whatever" }),
      ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("limits auth code exchanges by address", async () => {
      mockLimitedIpScopes.add("exchange-auth-code");
      await expect(
        authRouter.createCaller(publicCtx()).exchangeAuthCode({ code: "whatever" }),
      ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });
  });

  describe("auth codes", () => {
    it("are only issued for allowlisted destinations", async () => {
      const caller = authRouter.createCaller(await memberCtx(member.id));
      await expect(
        caller.generateAuthCode({ redirectUri: "https://elsewhere.example.org/landing" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const { code } = await caller.generateAuthCode({
        redirectUri: "https://billing.example.com/portal?x=1",
      });
      expect(code).toEqual(expect.any(String));
    });

    it("can be exchanged only once, even concurrently", async () => {
      const caller = authRouter.createCaller(await memberCtx(member.id));
      const { code } = await caller.generateAuthCode({
        redirectUri: "https://billing.example.com/portal",
      });

      const results = await Promise.allSettled([
        authRouter
          .createCaller(publicCtx())
          .exchangeAuthCode({ code, redirectUri: "https://billing.example.com/callback" }),
        authRouter
          .createCaller(publicCtx())
          .exchangeAuthCode({ code, redirectUri: "https://billing.example.com/callback" }),
        authRouter
          .createCaller(publicCtx())
          .exchangeAuthCode({ code, redirectUri: "https://billing.example.com/callback" }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });

    describe("destination binding", () => {
      const issue = async () => {
        const caller = authRouter.createCaller(await memberCtx(member.id));
        const { code } = await caller.generateAuthCode({
          redirectUri: "https://billing.example.com/portal",
        });
        return code;
      };
      const exchange = (input: { code: string; redirectUri?: string }) =>
        authRouter.createCaller(publicCtx()).exchangeAuthCode(input);

      it("exchanges for the origin the code was issued to", async () => {
        const code = await issue();
        await expect(
          exchange({ code, redirectUri: "https://billing.example.com/callback" }),
        ).resolves.toBeTruthy();
      });

      it("refuses a different origin", async () => {
        const code = await issue();
        await expect(
          exchange({ code, redirectUri: "https://elsewhere.example.org/callback" }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      });

      it("refuses a bound code when no destination is sent", async () => {
        const code = await issue();
        await expect(exchange({ code })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        // The refused attempt does not consume the code.
        await expect(
          exchange({ code, redirectUri: "https://billing.example.com/callback" }),
        ).resolves.toBeTruthy();
      });

      it("still exchanges a code that has no destination", async () => {
        const code = generateSecureToken(32);
        await AppDataSource.getRepository(AuthCode).save(
          AppDataSource.getRepository(AuthCode).create({
            userId: member.id,
            codeHash: await hashApiKey(code),
            redirectOrigin: null,
            expiresAt: new Date(Date.now() + 60_000),
            used: false,
          }),
        );
        await expect(exchange({ code })).resolves.toBeTruthy();
      });

      it("requires the destination once the setting is on", async () => {
        const settings = config.authCodes as { requireRedirectUri: boolean };
        settings.requireRedirectUri = true;
        try {
          await expect(exchange({ code: await issue() })).rejects.toMatchObject({
            code: "BAD_REQUEST",
          });
        } finally {
          settings.requireRedirectUri = false;
        }
      });
    });

    it("are refused once expired", async () => {
      const caller = authRouter.createCaller(await memberCtx(member.id));
      const { code } = await caller.generateAuthCode({
        redirectUri: "https://billing.example.com/portal",
      });
      await AppDataSource.getRepository(AuthCode).update(
        { userId: member.id, used: false },
        { expiresAt: new Date(Date.now() - 1000) },
      );
      await expect(
        authRouter
          .createCaller(publicCtx())
          .exchangeAuthCode({ code, redirectUri: "https://billing.example.com/callback" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("ended sessions", () => {
    /** The request context a real access token gets. */
    const tokenCtx = (accessToken: string) =>
      createContext({
        req: { headers: { authorization: `Bearer ${accessToken}` }, socket: {} },
        res: {},
      } as unknown as Parameters<typeof createContext>[0]);

    async function twoSessions(local: string) {
      const user = await createMember(local, "member");
      // auth.me's output schema needs a join date.
      await AppDataSource.getRepository(UserOrganization).update(
        { userId: user.id },
        { joinedAt: new Date() },
      );
      const signIn = async () => {
        const result = await authRouter
          .createCaller(publicCtx())
          .login({ email: user.email, password: PASSWORD });
        if (result.mfaRequired) throw new Error("unexpected MFA challenge");
        return result.accessToken;
      };
      return { user, first: await signIn(), second: await signIn() };
    }

    async function expectRefused(accessToken: string) {
      const caller = authRouter.createCaller(await tokenCtx(accessToken));
      await expect(caller.me()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(
        caller.generateAuthCode({ redirectUri: "https://billing.example.com/portal" }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }

    it("refuses the access token of a session ended from another device", async () => {
      const { first, second } = await twoSessions("revoke-others");
      await expect(authRouter.createCaller(await tokenCtx(second)).me()).resolves.toBeTruthy();

      await authRouter.createCaller(await tokenCtx(first)).revokeAllOtherSessions();

      await expectRefused(second);
      await expect(authRouter.createCaller(await tokenCtx(first)).me()).resolves.toBeTruthy();
    });

    it("refuses the access token of an expired session", async () => {
      const { user, first } = await twoSessions("expired-session");
      await AppDataSource.getRepository(Session).update(
        { userId: user.id },
        { expiresAt: new Date(Date.now() - 1000) },
      );
      await expectRefused(first);
    });
  });

  describe("owner role", () => {
    it("an admin cannot make a member owner", async () => {
      const caller = organizationsRouter.createCaller(await memberCtx(admin.id));
      await expect(
        caller.updateMemberRole({ userId: member.id, role: "owner" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("an admin cannot demote or remove an owner", async () => {
      const caller = organizationsRouter.createCaller(await memberCtx(admin.id));
      await expect(
        caller.updateMemberRole({ userId: owner.id, role: "member" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller.removeMember({ userId: owner.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    });

    it("an admin cannot invite an owner", async () => {
      const caller = invitationsRouter.createCaller(await memberCtx(admin.id));
      await expect(
        caller.sendInvitation({ email: `invitee@${DOMAIN}`, role: "owner" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("rejects malformed permissions", async () => {
      const caller = organizationsRouter.createCaller(await memberCtx(owner.id));
      await expect(
        caller.updateMemberRole({ userId: member.id, role: "member", permissions: ["everything"] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("an owner can make a member owner", async () => {
      const caller = organizationsRouter.createCaller(await memberCtx(owner.id));
      const result = await caller.updateMemberRole({ userId: member.id, role: "owner" });
      expect(result.data.role).toBe("owner");
    });
  });
});
