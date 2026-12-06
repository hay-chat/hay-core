import { t, scopedProcedure } from "@server/trpc";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { AppDataSource } from "@server/database/data-source";
import { ApiKey } from "@server/entities/apikey.entity";
import { generateApiKey, hashApiKey } from "@server/lib/auth/utils/hashing";
import { ApiTokenScope } from "@server/types/api-token-scopes";
import { RESOURCES, ACTIONS } from "@server/types/scopes";
import { auditLogService } from "@server/services/audit-log.service";
import type { AuthUser } from "@server/lib/auth/AuthUser";
import { requireMfaStepUp } from "@server/trpc/middleware/mfa";

// Schema for creating an API token
const createApiTokenSchema = z.object({
  name: z.string().min(1, "Token name is required").max(255),
  scopes: z.array(z.nativeEnum(ApiTokenScope)).optional().default([]),
  expiresAt: z.date().optional(),
});

// Schema for updating an API token
const updateApiTokenSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(255).optional(),
  scopes: z.array(z.nativeEnum(ApiTokenScope)).optional(),
});

// Schema for revoking/deleting an API token
const tokenIdSchema = z.object({
  id: z.string().uuid(),
});

const DEFAULT_TOKEN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const TOKEN_PREFIX_LENGTH = 8;

/** The token's real first characters; tokens from before prefixes were kept show none. */
function maskedKey(key: Pick<ApiKey, "keyPrefix">): string {
  return `${key.keyPrefix ?? "hay_"}****`;
}

/** Token rows with the display columns the authentication path doesn't load. */
function selectTokens() {
  return AppDataSource.getRepository(ApiKey).createQueryBuilder("key").addSelect("key.keyPrefix");
}

/**
 * The user scopes a token scope stands for: "write" covers create and update
 * (as AuthUser.hasScope does for token callers); every other action is itself.
 */
function userScopesFor(scope: ApiTokenScope): Array<[string, string]> {
  const [resource, action] = scope.split(":");
  if (action === "write") {
    return [
      [resource, ACTIONS.CREATE],
      [resource, ACTIONS.UPDATE],
    ];
  }
  return [[resource, action ?? ACTIONS.ALL]];
}

/** A token may carry only scopes its creator holds, so `*:*` needs a caller who holds `*:*`. */
function assertCallerHoldsScopes(user: AuthUser | undefined, scopes: ApiTokenScope[]): void {
  const missing = scopes.filter(
    (scope) =>
      !user || !userScopesFor(scope).every(([resource, action]) => user.hasScope(resource, action)),
  );
  if (missing.length > 0) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `You cannot grant scopes you do not hold: ${missing.join(", ")}`,
    });
  }
}

export const apiTokensRouter = t.router({
  /**
   * Create a new API token
   * Returns the plain token ONLY ONCE
   */
  create: scopedProcedure(RESOURCES.API_KEYS, ACTIONS.CREATE)
    .use(requireMfaStepUp)
    .input(createApiTokenSchema)
    .mutation(async ({ input, ctx }) => {
      assertCallerHoldsScopes(ctx.user, input.scopes);
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID is required",
        });
      }

      // Generate the API token
      const token = generateApiKey();
      const tokenHash = await hashApiKey(token);

      // Convert scopes to the ApiKeyScope format (resource/actions pairs)
      const scopesFormatted = input.scopes.map((scope) => {
        const [resource, action] = scope.split(":");
        return {
          resource: resource || "*",
          actions: action ? [action] : ["*"],
        };
      });

      // Create the API key entity
      const apiKeyRepository = AppDataSource.getRepository(ApiKey);
      const apiKeyEntity = apiKeyRepository.create({
        organizationId: ctx.organizationId,
        keyHash: tokenHash,
        name: input.name,
        scopes: scopesFormatted,
        expiresAt: input.expiresAt ?? new Date(Date.now() + DEFAULT_TOKEN_LIFETIME_MS),
        isActive: true,
        keyPrefix: token.slice(0, TOKEN_PREFIX_LENGTH),
        createdByUserId: ctx.user?.id,
      });

      await apiKeyRepository.save(apiKeyEntity);
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "apikey.create",
        resource: "api_key",
        changes: { apiKeyId: apiKeyEntity.id, name: input.name, scopes: input.scopes },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return {
        id: apiKeyEntity.id,
        token, // Return plain token ONLY ONCE
        name: apiKeyEntity.name,
        scopes: input.scopes,
        createdAt: apiKeyEntity.createdAt,
        expiresAt: apiKeyEntity.expiresAt,
      };
    }),

  /**
   * List all API tokens for the current organization
   * Returns masked keys (never shows full token again)
   */
  list: scopedProcedure(RESOURCES.API_KEYS, ACTIONS.READ).query(async ({ ctx }) => {
    if (!ctx.organizationId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Organization ID is required",
      });
    }

    const apiKeys = await selectTokens()
      .where("key.organizationId = :organizationId", { organizationId: ctx.organizationId })
      .orderBy("key.createdAt", "DESC")
      .getMany();

    // Return tokens with masked keys
    return apiKeys.map((key) => {
      // Flatten scopes back to string array
      const scopeStrings = key.scopes.map((scope) => {
        if (scope.actions.includes("*")) {
          return `${scope.resource}:*`;
        }
        return scope.actions.map((action) => `${scope.resource}:${action}`).join(",");
      });

      return {
        id: key.id,
        name: key.name,
        maskedKey: maskedKey(key),
        scopes: scopeStrings,
        createdAt: key.createdAt,
        lastUsedAt: key.lastUsedAt,
        expiresAt: key.expiresAt,
        isActive: key.isActive,
      };
    });
  }),

  /**
   * Update an API token (name and scopes only)
   */
  update: scopedProcedure(RESOURCES.API_KEYS, ACTIONS.UPDATE)
    .use(requireMfaStepUp)
    .input(updateApiTokenSchema)
    .mutation(async ({ input, ctx }) => {
      if (input.scopes) assertCallerHoldsScopes(ctx.user, input.scopes);
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID is required",
        });
      }

      const apiKeyRepository = AppDataSource.getRepository(ApiKey);
      const apiKey = await apiKeyRepository.findOne({
        where: {
          id: input.id,
          organizationId: ctx.organizationId,
        },
      });

      if (!apiKey) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "API token not found",
        });
      }

      // Update name if provided
      if (input.name !== undefined) {
        apiKey.name = input.name;
      }

      // Update scopes if provided
      if (input.scopes !== undefined) {
        apiKey.scopes = input.scopes.map((scope) => {
          const [resource, action] = scope.split(":");
          return {
            resource: resource || "*",
            actions: action ? [action] : ["*"],
          };
        });
      }

      await apiKeyRepository.save(apiKey);

      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "apikey.update",
        resource: "apikey",
        changes: { apiKeyId: apiKey.id, name: input.name, scopes: input.scopes },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return {
        success: true,
        token: {
          id: apiKey.id,
          name: apiKey.name,
          scopes: input.scopes,
        },
      };
    }),

  /**
   * Revoke an API token (soft delete - sets isActive to false)
   */
  revoke: scopedProcedure(RESOURCES.API_KEYS, ACTIONS.DELETE)
    .input(tokenIdSchema)
    .mutation(async ({ input, ctx }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID is required",
        });
      }

      const apiKeyRepository = AppDataSource.getRepository(ApiKey);
      const apiKey = await apiKeyRepository.findOne({
        where: {
          id: input.id,
          organizationId: ctx.organizationId,
        },
      });

      if (!apiKey) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "API token not found",
        });
      }

      apiKey.isActive = false;
      await apiKeyRepository.save(apiKey);
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "apikey.revoke",
        resource: "api_key",
        changes: { apiKeyId: apiKey.id },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return {
        success: true,
        message: "API token revoked successfully",
      };
    }),

  /**
   * Permanently delete an API token
   */
  delete: scopedProcedure(RESOURCES.API_KEYS, ACTIONS.DELETE)
    .input(tokenIdSchema)
    .mutation(async ({ input, ctx }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID is required",
        });
      }

      const apiKeyRepository = AppDataSource.getRepository(ApiKey);
      const apiKey = await apiKeyRepository.findOne({
        where: {
          id: input.id,
          organizationId: ctx.organizationId,
        },
      });

      if (!apiKey) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "API token not found",
        });
      }

      await apiKeyRepository.remove(apiKey);
      await auditLogService.record({
        userId: ctx.user?.id,
        organizationId: ctx.organizationId,
        action: "apikey.revoke",
        resource: "api_key",
        changes: { apiKeyId: input.id, deleted: true },
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });

      return {
        success: true,
        message: "API token deleted successfully",
      };
    }),

  /**
   * Get a single API token by ID
   */
  getById: scopedProcedure(RESOURCES.API_KEYS, ACTIONS.READ)
    .input(tokenIdSchema)
    .query(async ({ input, ctx }) => {
      if (!ctx.organizationId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Organization ID is required",
        });
      }

      const apiKey = await selectTokens()
        .where("key.id = :id AND key.organizationId = :organizationId", {
          id: input.id,
          organizationId: ctx.organizationId,
        })
        .getOne();

      if (!apiKey) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "API token not found",
        });
      }

      // Flatten scopes to string array
      const scopeStrings = apiKey.scopes.map((scope) => {
        if (scope.actions.includes("*")) {
          return `${scope.resource}:*`;
        }
        return scope.actions.map((action) => `${scope.resource}:${action}`).join(",");
      });

      return {
        id: apiKey.id,
        name: apiKey.name,
        maskedKey: maskedKey(apiKey),
        scopes: scopeStrings,
        createdAt: apiKey.createdAt,
        lastUsedAt: apiKey.lastUsedAt,
        expiresAt: apiKey.expiresAt,
        isActive: apiKey.isActive,
      };
    }),
});
