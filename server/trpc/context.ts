import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import { TRPCError } from "@trpc/server";
import { AuthUser } from "@server/lib/auth/AuthUser";
import { authenticate } from "@server/lib/auth/middleware";
import type { ListParams } from "./middleware/pagination";
import type { Request } from "express";
import { createLogger } from "@server/lib/logger";
import { getClientIp } from "@server/lib/client-ip";
import { isCanonicalUuid } from "@server/lib/validation/uuid";

const logger = createLogger("trpc-context");

export interface Context {
  user: AuthUser | null;
  organizationId: string | null;
  req: CreateExpressContextOptions["req"];
  res: CreateExpressContextOptions["res"];
  listParams?: ListParams; // Added by pagination middleware
  ipAddress?: string;
  userAgent?: string;
}

interface RequestWithAuthError extends Request {
  authError?: string;
  authDenied?: TRPCError;
  /** Who signed in when the requested organization was refused. */
  userWithoutOrganization?: AuthUser | null;
}

export const createContext = async ({
  req,
  res,
}: CreateExpressContextOptions): Promise<Context> => {
  // Authenticate the request
  let user: AuthUser | null = null;

  try {
    user = await authenticate(req);
  } catch (error) {
    // Log authentication errors but don't fail context creation
    if (error instanceof TRPCError && error.code === "FORBIDDEN") {
      // Valid credentials, wrong organization: procedures that need a user report this.
      (req as RequestWithAuthError).authDenied = error;
      const signedInUser = await authenticate(req, { ignoreOrganization: true }).catch(() => null);
      if (signedInUser?.authMethod !== "apikey") {
        (req as RequestWithAuthError).userWithoutOrganization = signedInUser;
      }
    } else if (error instanceof Error) {
      logger.error({ err: error }, "Authentication error");

      // Store the error for procedures that require auth
      // This allows us to provide better error messages
      if (error.message.includes("Token has expired") || error.message.includes("token expired")) {
        // We'll let the auth middleware handle this with proper TRPC error
        (req as RequestWithAuthError).authError = error.message;
      }
    } else {
      logger.error({ err: error }, "Authentication error");
    }
    // Authentication errors will be handled by procedures that require auth
  }

  // Extract organizationId from header
  const header = req.headers["x-organization-id"];
  const organizationId = typeof header === "string" && isCanonicalUuid(header) ? header : null;

  const ipAddress = getClientIp(req.headers, req.socket.remoteAddress);

  // Extract user agent
  const userAgent = (req.headers["user-agent"] as string) || "Unknown";

  const context: Context = {
    user,
    organizationId,
    req,
    res,
    ipAddress,
    userAgent,
  };

  return context;
};
