import crypto from "crypto";
import type { Response } from "express";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { IsNull } from "typeorm";
import { AppDataSource } from "@server/database/data-source";
import { runAsSystem } from "@server/database/organization-context";
import {
  McpOAuthClient,
  type McpOAuthClientRegistration,
} from "@server/database/entities/mcp-oauth-client.entity";
import { McpOAuthAuthorization } from "@server/database/entities/mcp-oauth-authorization.entity";
import { McpOAuthGrant } from "@server/database/entities/mcp-oauth-grant.entity";
import { User } from "@server/entities/user.entity";
import { getApiUrl, getDashboardUrl } from "@server/config/env";

/**
 * The OAuth 2.1 authorization server behind the MCP endpoint.
 *
 * A client (Claude, an IDE) registers itself, sends the person to
 * `/v1/oauth/authorize`, and the person approves the connection on the
 * dashboard's consent page for the organization they are working in. The client
 * then trades the code for an access token (1 hour) and a rotating refresh
 * token. A connection ends a fixed time after it was approved, however often it
 * is refreshed; the client then has to be approved again. Tokens are random strings stored as SHA-256 only, and work on the MCP
 * endpoint alone: nothing else in the API accepts them.
 */

export const MCP_SCOPES = { READ: "hay:read", WRITE: "hay:write" } as const;
export const MCP_SUPPORTED_SCOPES: string[] = [MCP_SCOPES.READ, MCP_SCOPES.WRITE];

export const MCP_PATH = "/v1/mcp";
export const MCP_OAUTH_PATH = "/v1/oauth";
/** Dashboard page where the person approves or declines a connection. */
export const MCP_CONSENT_PATH = "/connect/mcp";

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/** Counted from the grant's `createdAt`, which rotation never changes. */
const GRANT_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const AUTHORIZATION_CODE_TTL_MS = 2 * 60 * 1000;
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

// Neither prefix contains "hay_", which the API reads as an organization API token.
const ACCESS_TOKEN_PREFIX = "hmcp_at_";
const REFRESH_TOKEN_PREFIX = "hmcp_rt_";

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_STATE_LENGTH = 2000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes a browser would run or read locally instead of opening an app. */
const REFUSED_REDIRECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
  "ws:",
  "wss:",
  "ftp:",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mcpResourceUrl(): string {
  return `${getApiUrl()}${MCP_PATH}`;
}

export function mcpIssuerUrl(): string {
  return `${getApiUrl()}${MCP_OAUTH_PATH}`;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function newToken(prefix = ""): string {
  return `${prefix}${crypto.randomBytes(32).toString("base64url")}`;
}

export function sameResource(a: string, b: string): boolean {
  return a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

/**
 * Where a client may be sent back to: an https page, a loopback http port
 * (native apps), or an app's own scheme. Never something the browser itself
 * would execute, since the consent page navigates to it.
 */
export function isAllowedRedirectUri(value: string): boolean {
  if (value.length > MAX_URI_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return !REFUSED_REDIRECT_SCHEMES.has(url.protocol);
}

function toClientInformation(client: McpOAuthClient): OAuthClientInformationFull {
  return {
    ...client.registration,
    client_id: client.id,
    client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    redirect_uris: client.redirectUris,
    token_endpoint_auth_method: "none",
  } as OAuthClientInformationFull;
}

const clientsStore: OAuthRegisteredClientsStore = {
  async getClient(clientId) {
    if (!UUID.test(clientId)) return undefined;
    const client = await AppDataSource.getRepository(McpOAuthClient).findOne({
      where: { id: clientId },
    });
    return client ? toClientInformation(client) : undefined;
  },

  // TODO: remove clients that never got a grant; registration is open and only rate limited.
  async registerClient(metadata) {
    const redirectUris = metadata.redirect_uris ?? [];
    if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(
        `Between 1 and ${MAX_REDIRECT_URIS} redirect_uris are required`,
      );
    }
    const refused = redirectUris.find((uri) => !isAllowedRedirectUri(uri));
    if (refused !== undefined) {
      throw new InvalidClientMetadataError(
        "redirect_uris must be https, http on a loopback host, or an app scheme",
      );
    }

    // Only known fields of bounded size are kept. Every client is public: no
    // secret is issued or stored, PKCE is the proof.
    const clientName = metadata.client_name?.slice(0, 255);
    const bounded = (uri: string | undefined) =>
      uri && uri.length <= MAX_URI_LENGTH ? uri : undefined;
    const registration: McpOAuthClientRegistration = {
      client_name: clientName,
      client_uri: bounded(metadata.client_uri),
      logo_uri: bounded(metadata.logo_uri),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };

    const repository = AppDataSource.getRepository(McpOAuthClient);
    const client = await repository.save(
      repository.create({
        clientName: clientName ?? null,
        redirectUris,
        registration,
      }),
    );
    return toClientInformation(client);
  },
};

interface IssuedTokens {
  tokens: OAuthTokens;
  accessTokenHash: string;
  accessExpiresAt: Date;
  refreshTokenHash: string;
  refreshExpiresAt: Date;
}

function grantEndsAt(approvedAt: Date): Date {
  return new Date(approvedAt.getTime() + GRANT_LIFETIME_MS);
}

/** New tokens for a grant; neither lasts past `endsAt`. */
function issueTokens(scopes: string[], endsAt: Date): IssuedTokens {
  const accessToken = newToken(ACCESS_TOKEN_PREFIX);
  const refreshToken = newToken(REFRESH_TOKEN_PREFIX);
  const now = Date.now();
  const accessExpiresAt = new Date(
    Math.min(now + ACCESS_TOKEN_TTL_SECONDS * 1000, endsAt.getTime()),
  );
  return {
    tokens: {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor((accessExpiresAt.getTime() - now) / 1000),
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    },
    accessTokenHash: sha256(accessToken),
    accessExpiresAt,
    refreshTokenHash: sha256(refreshToken),
    refreshExpiresAt: endsAt,
  };
}

/** What a verified access token says about its connection (`AuthInfo.extra`). */
export interface McpGrantContext {
  grantId: string;
  userId: string;
  organizationId: string;
  ssoOrganizationId?: string;
  tokenVersion: number;
  clientName?: string;
}

/** A row as `UPDATE ... RETURNING *` gives it back. */
interface AuthorizationRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  state: string | null;
  scopes: string[];
  resource: string | null;
  user_id: string | null;
  organization_id: string | null;
  sso_organization_id: string | null;
}

function firstRow<T>(raw: unknown): T | undefined {
  return (raw as T[] | undefined)?.[0];
}

export const mcpOAuthProvider: OAuthServerProvider = {
  get clientsStore() {
    return clientsStore;
  },

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    if (params.resource && !sameResource(params.resource.href, mcpResourceUrl())) {
      throw new InvalidTargetError("Unknown resource");
    }
    if (params.codeChallenge.length > 128 || (params.state?.length ?? 0) > MAX_STATE_LENGTH) {
      throw new InvalidRequestError("code_challenge or state is too long");
    }
    const requested = (params.scopes ?? []).filter((scope) => MCP_SUPPORTED_SCOPES.includes(scope));

    const repository = AppDataSource.getRepository(McpOAuthAuthorization);
    await repository
      .createQueryBuilder()
      .delete()
      .where("expires_at < now() - interval '1 hour'")
      .execute();

    const requestToken = newToken();
    await repository.save(
      repository.create({
        requestHash: sha256(requestToken),
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        state: params.state ?? null,
        codeChallenge: params.codeChallenge,
        scopes: requested.length > 0 ? requested : MCP_SUPPORTED_SCOPES,
        resource: params.resource?.href ?? null,
        expiresAt: new Date(Date.now() + CONSENT_TTL_MS),
      }),
    );

    const consentUrl = new URL(`${getDashboardUrl()}${MCP_CONSENT_PATH}`);
    consentUrl.searchParams.set("request", requestToken);
    res.redirect(302, consentUrl.href);
  },

  async challengeForAuthorizationCode(client, authorizationCode): Promise<string> {
    const authorization = await AppDataSource.getRepository(McpOAuthAuthorization)
      .createQueryBuilder("authorization")
      .where("authorization.code_hash = :codeHash", { codeHash: sha256(authorizationCode) })
      .andWhere("authorization.client_id = :clientId", { clientId: client.client_id })
      .andWhere("authorization.consumed_at IS NULL")
      .andWhere("authorization.expires_at > now()")
      .getOne();
    if (!authorization) throw new InvalidGrantError("Invalid or expired authorization code");
    return authorization.codeChallenge;
  },

  async exchangeAuthorizationCode(
    client,
    authorizationCode,
    _codeVerifier,
    redirectUri,
    resource,
  ): Promise<OAuthTokens> {
    // Claimed in one statement, so a code can be exchanged once however many requests race.
    const claimed = await AppDataSource.createQueryBuilder()
      .update(McpOAuthAuthorization)
      .set({ consumedAt: () => "now()" })
      .where(
        "code_hash = :codeHash AND client_id = :clientId AND consumed_at IS NULL AND expires_at > now()",
        { codeHash: sha256(authorizationCode), clientId: client.client_id },
      )
      .returning("*")
      .execute();
    const authorization = firstRow<AuthorizationRow>(claimed.raw);
    if (!authorization?.user_id || !authorization.organization_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }
    if (redirectUri !== undefined && redirectUri !== authorization.redirect_uri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    if (
      resource &&
      authorization.resource &&
      !sameResource(resource.href, authorization.resource)
    ) {
      throw new InvalidTargetError("resource does not match the authorization request");
    }

    const user = await AppDataSource.getRepository(User).findOne({
      where: { id: authorization.user_id },
    });
    if (!user?.isActive) throw new InvalidGrantError("Invalid or expired authorization code");

    const approvedAt = new Date();
    const issued = issueTokens(authorization.scopes, grantEndsAt(approvedAt));
    const organizationId = authorization.organization_id;
    await runAsSystem("mcp oauth grant created from an authorization code", () => {
      const repository = AppDataSource.getRepository(McpOAuthGrant);
      return repository.save(
        repository.create({
          createdAt: approvedAt,
          organizationId,
          userId: user.id,
          clientId: client.client_id,
          scopes: authorization.scopes,
          resource: authorization.resource,
          ssoOrganizationId: authorization.sso_organization_id,
          tokenVersion: user.tokenVersion ?? 0,
          accessTokenHash: issued.accessTokenHash,
          accessExpiresAt: issued.accessExpiresAt,
          refreshTokenHash: issued.refreshTokenHash,
          refreshExpiresAt: issued.refreshExpiresAt,
        }),
      );
    });
    return issued.tokens;
  },

  async exchangeRefreshToken(client, refreshToken): Promise<OAuthTokens> {
    const presentedHash = sha256(refreshToken);
    return runAsSystem("mcp oauth refresh token lookup by hash", async () => {
      const repository = AppDataSource.getRepository(McpOAuthGrant);
      const grant = await repository.findOne({
        where: { refreshTokenHash: presentedHash, clientId: client.client_id },
      });

      if (!grant) {
        // A refresh token that was already replaced is being used again: it leaked
        // or the client lost track. Either way the connection ends.
        await repository
          .createQueryBuilder()
          .update()
          .set({ revokedAt: () => "now()" })
          .where(
            "previous_refresh_token_hash = :presentedHash AND client_id = :clientId AND revoked_at IS NULL",
            { presentedHash, clientId: client.client_id },
          )
          .execute();
        throw new InvalidGrantError("Invalid refresh token");
      }

      const endsAt = grantEndsAt(grant.createdAt);
      if (endsAt.getTime() <= Date.now()) {
        await repository.update({ id: grant.id, revokedAt: IsNull() }, { revokedAt: new Date() });
        throw new InvalidGrantError("This connection has expired; approve it again");
      }

      const issued = issueTokens(grant.scopes, endsAt);
      // The old hash is in the WHERE, so of two concurrent refreshes only one rotates.
      const rotated = await repository
        .createQueryBuilder()
        .update()
        .set({
          accessTokenHash: issued.accessTokenHash,
          accessExpiresAt: issued.accessExpiresAt,
          refreshTokenHash: issued.refreshTokenHash,
          previousRefreshTokenHash: presentedHash,
          refreshExpiresAt: issued.refreshExpiresAt,
        })
        .where(
          "id = :id AND refresh_token_hash = :presentedHash AND revoked_at IS NULL AND refresh_expires_at > now()",
          { id: grant.id, presentedHash },
        )
        .execute();
      if (!rotated.affected) throw new InvalidGrantError("Invalid refresh token");
      return issued.tokens;
    });
  },

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) throw new InvalidTokenError("Invalid access token");

    return runAsSystem("mcp oauth access token lookup by hash", async () => {
      const repository = AppDataSource.getRepository(McpOAuthGrant);
      const grant = await repository.findOne({
        where: { accessTokenHash: sha256(token) },
        relations: { client: true },
      });
      if (!grant || grant.revokedAt) throw new InvalidTokenError("Invalid access token");
      if (
        grant.accessExpiresAt.getTime() <= Date.now() ||
        grantEndsAt(grant.createdAt).getTime() <= Date.now()
      ) {
        throw new InvalidTokenError("Access token has expired");
      }

      const now = new Date();
      if (
        !grant.lastUsedAt ||
        now.getTime() - grant.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS
      ) {
        await repository.update({ id: grant.id }, { lastUsedAt: now });
      }

      const context: McpGrantContext = {
        grantId: grant.id,
        userId: grant.userId,
        organizationId: grant.organizationId,
        ssoOrganizationId: grant.ssoOrganizationId ?? undefined,
        tokenVersion: grant.tokenVersion,
        clientName: grant.client?.clientName ?? undefined,
      };
      return {
        token,
        clientId: grant.clientId,
        scopes: grant.scopes,
        expiresAt: Math.floor(grant.accessExpiresAt.getTime() / 1000),
        resource: new URL(mcpResourceUrl()),
        extra: { ...context },
      };
    });
  },

  async revokeToken(client, request: OAuthTokenRevocationRequest): Promise<void> {
    const tokenHash = sha256(request.token);
    await runAsSystem("mcp oauth token revocation by hash", () =>
      AppDataSource.getRepository(McpOAuthGrant)
        .createQueryBuilder()
        .update()
        .set({ revokedAt: () => "now()" })
        .where(
          "(access_token_hash = :tokenHash OR refresh_token_hash = :tokenHash) AND client_id = :clientId AND revoked_at IS NULL",
          { tokenHash, clientId: client.client_id },
        )
        .execute(),
    );
  },
};

// ---------------------------------------------------------------------------
// Consent (called by the dashboard through tRPC)
// ---------------------------------------------------------------------------

export interface McpConsentRequest {
  clientName: string;
  /** Host the person is sent back to, so they can see who receives access. */
  redirectHost: string;
  scopes: string[];
}

function redirectHost(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.host || url.protocol.replace(/:$/, "");
}

/** The pending request behind a consent link, or null when it is unknown, used or expired. */
export async function describeConsentRequest(
  requestToken: string,
): Promise<McpConsentRequest | null> {
  const authorization = await AppDataSource.getRepository(McpOAuthAuthorization)
    .createQueryBuilder("authorization")
    .leftJoinAndSelect("authorization.client", "client")
    .where("authorization.request_hash = :requestHash", { requestHash: sha256(requestToken) })
    .andWhere("authorization.user_id IS NULL")
    .andWhere("authorization.expires_at > now()")
    .getOne();
  if (!authorization) return null;
  return {
    clientName: authorization.client?.clientName || "An application",
    redirectHost: redirectHost(authorization.redirectUri),
    scopes: authorization.scopes,
  };
}

function callbackUrl(row: AuthorizationRow, params: Record<string, string>): string {
  const url = new URL(row.redirect_uri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (row.state) url.searchParams.set("state", row.state);
  url.searchParams.set("iss", mcpIssuerUrl());
  return url.href;
}

/**
 * Record the person's approval and return the URL that carries the code back
 * to the client. Null when the request is unknown, already answered or expired.
 */
export async function approveConsentRequest(
  requestToken: string,
  approver: { userId: string; organizationId: string; ssoOrganizationId?: string },
  options: { allowWrite: boolean },
): Promise<string | null> {
  const requestHash = sha256(requestToken);
  const repository = AppDataSource.getRepository(McpOAuthAuthorization);
  const pending = await repository.findOne({ where: { requestHash } });
  if (!pending) return null;

  const scopes = pending.scopes.filter((scope) => scope !== MCP_SCOPES.WRITE || options.allowWrite);
  if (!scopes.includes(MCP_SCOPES.READ)) scopes.unshift(MCP_SCOPES.READ);

  const code = newToken();
  const approved = await repository
    .createQueryBuilder()
    .update()
    .set({
      userId: approver.userId,
      organizationId: approver.organizationId,
      ssoOrganizationId: approver.ssoOrganizationId ?? null,
      scopes,
      codeHash: sha256(code),
      expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS),
    })
    .where("request_hash = :requestHash AND user_id IS NULL AND expires_at > now()", {
      requestHash,
    })
    .returning("*")
    .execute();
  const row = firstRow<AuthorizationRow>(approved.raw);
  return row ? callbackUrl(row, { code }) : null;
}

/** Drop the request and return the URL that tells the client it was declined. */
export async function denyConsentRequest(requestToken: string): Promise<string | null> {
  const denied = await AppDataSource.getRepository(McpOAuthAuthorization)
    .createQueryBuilder()
    .delete()
    .where("request_hash = :requestHash AND user_id IS NULL", {
      requestHash: sha256(requestToken),
    })
    .returning("*")
    .execute();
  const row = firstRow<AuthorizationRow>(denied.raw);
  return row
    ? callbackUrl(row, {
        error: "access_denied",
        error_description: "The request was declined",
      })
    : null;
}

// ---------------------------------------------------------------------------
// Connections (the person's own, in the current organization)
// ---------------------------------------------------------------------------

export interface McpConnection {
  id: string;
  clientName: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
}

export async function listConnections(
  userId: string,
  organizationId: string,
): Promise<McpConnection[]> {
  const grants = await AppDataSource.getRepository(McpOAuthGrant)
    .createQueryBuilder("grant")
    .leftJoinAndSelect("grant.client", "client")
    .where("grant.user_id = :userId AND grant.organization_id = :organizationId", {
      userId,
      organizationId,
    })
    .andWhere("grant.revoked_at IS NULL AND grant.refresh_expires_at > now()")
    .andWhere("grant.created_at > :oldestLive", {
      oldestLive: new Date(Date.now() - GRANT_LIFETIME_MS),
    })
    .orderBy("grant.created_at", "DESC")
    .getMany();
  return grants.map((grant) => ({
    id: grant.id,
    clientName: grant.client?.clientName || "An application",
    scopes: grant.scopes,
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt ?? null,
  }));
}

export async function revokeConnection(
  id: string,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  const result = await AppDataSource.getRepository(McpOAuthGrant).update(
    { id, userId, organizationId },
    { revokedAt: new Date() },
  );
  return !!result.affected;
}
