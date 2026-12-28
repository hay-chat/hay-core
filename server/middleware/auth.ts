import { Request, Response, NextFunction } from "express";
import { requireAuth, requireAdmin } from "@server/lib/auth/middleware";
import { AuthUser } from "@server/lib/auth/AuthUser";
import { TRPCError } from "@trpc/server";
import { mfaService } from "@server/services/mfa.service";
import { assertOrganizationNotSuspended } from "@server/trpc/middleware/suspension";
import { runInOrganization } from "@server/database/organization-context";
import { isCanonicalUuid } from "@server/lib/validation/uuid";

function parseOrganizationIdHeader(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return isCanonicalUuid(trimmed) ? trimmed : undefined;
}

/** Answer a FORBIDDEN rule failure as 403, keeping the `type` clients act on. */
function sendForbidden(res: Response, error: unknown): boolean {
  if (!(error instanceof TRPCError) || error.code !== "FORBIDDEN") return false;
  res.status(403).json({
    error: error.message,
    type: (error.cause as { type?: string } | undefined)?.type,
  });
  return true;
}

// Extend Express Request type
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      organizationId?: string;
    }
  }
}

/**
 * Express middleware for admin-only endpoints
 */
export const withAdminAuth = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    // First authenticate
    const user = await requireAuth(req);
    const organizationId = parseOrganizationIdHeader(req.headers["x-organization-id"]);

    if (!organizationId) {
      res.status(400).json({ error: "x-organization-id header required" });
      return;
    }

    // Check admin permissions
    requireAdmin(user);

    // The same organization rules `isAuthed` applies to tRPC procedures
    assertOrganizationNotSuspended(user.userOrganization?.organization, req.path);
    await mfaService.assertEnrolledIfRequired(user);

    // Populate request
    req.user = user;
    req.organizationId = organizationId;

    runInOrganization(organizationId, () => next());
  } catch (error) {
    if (sendForbidden(res, error)) return;
    const message = error instanceof Error ? error.message : "Authentication required";
    const status = message.includes("Admin") ? 403 : 401;
    res.status(status).json({ error: message });
  }
};

/**
 * Express counterpart of the `requireMfaStepUp` tRPC middleware. Goes after
 * `withAdminAuth`.
 */
export const withMfaStepUp = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    await mfaService.assertStepUp(req.user!);
    next();
  } catch (error) {
    if (!sendForbidden(res, error)) next(error);
  }
};
