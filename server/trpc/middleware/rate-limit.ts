import { t } from "../init";
import { TRPCError } from "@trpc/server";
import { rateLimitService } from "@server/services/rate-limit.service";

/**
 * Rate limit options
 */
export interface RateLimitOptions {
  /**
   * Maximum number of requests allowed in the window
   */
  max: number;

  /**
   * Time window in milliseconds
   */
  windowMs: number;

  /**
   * Key prefix for Redis storage
   */
  keyPrefix?: string;

  /**
   * Whether to use user ID (true) or IP address (false) as identifier
   * Defaults to true for authenticated endpoints, false for public endpoints
   */
  useUserId?: boolean;

  /**
   * If true, reject requests when Redis is unavailable instead of allowing them.
   * Use for sensitive endpoints (login, registration, password reset) where
   * bypassing rate limits is a security risk.
   */
  failClosed?: boolean;
}

/**
 * Rate limiting middleware: a fixed window counted atomically by
 * `rateLimitService`, so concurrent requests cannot all pass on the same count.
 * While Redis is down, `failClosed` limits refuse and the others count per process.
 */
export const rateLimitMiddleware = (options: RateLimitOptions) => {
  return t.middleware(async ({ ctx, path, next }) => {
    const { max, windowMs, keyPrefix = "default", useUserId = true, failClosed = false } = options;

    // Determine identifier (user ID or IP address). "anonymous" is a shared
    // fallback for requests that carry neither.
    const identifier = (useUserId && ctx.user?.id) || ctx.ipAddress || "anonymous";

    const { limited, remaining, resetAt } = await rateLimitService.checkKeyRateLimit(
      `trpc:${keyPrefix}:${path}:${identifier}`,
      max,
      Math.ceil(windowMs / 1000),
      failClosed,
    );

    if (limited) {
      const retryAfter = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: `Rate limit exceeded. Try again in ${retryAfter} seconds.`,
        cause: {
          retryAfter,
          limit: max,
          windowMs,
          remaining: 0,
        },
      });
    }

    return next({
      ctx: {
        ...ctx,
        rateLimit: { limit: max, remaining, reset: resetAt },
      },
    });
  });
};

/**
 * Create a rate-limited procedure
 */
export const rateLimitedProcedure = (options: RateLimitOptions) => {
  return t.procedure.use(rateLimitMiddleware(options));
};

/**
 * Predefined rate limit configurations
 */
export const RateLimits = {
  /**
   * Strict rate limit for sensitive operations (10 requests per hour)
   */
  STRICT: {
    max: 10,
    windowMs: 60 * 60 * 1000, // 1 hour
    keyPrefix: "strict",
    failClosed: true,
  },

  /**
   * Moderate rate limit for normal operations (100 requests per hour)
   */
  MODERATE: {
    max: 100,
    windowMs: 60 * 60 * 1000, // 1 hour
    keyPrefix: "moderate",
  },

  /**
   * Lenient rate limit for high-frequency operations (1000 requests per hour)
   */
  LENIENT: {
    max: 1000,
    windowMs: 60 * 60 * 1000, // 1 hour
    keyPrefix: "lenient",
  },

  /**
   * Per-minute rate limit for real-time operations (60 requests per minute)
   */
  PER_MINUTE: {
    max: 60,
    windowMs: 60 * 1000, // 1 minute
    keyPrefix: "per_minute",
  },

  /**
   * Invitation-specific rate limit (10 invitations per hour per user)
   */
  INVITATIONS: {
    max: 10,
    windowMs: 60 * 60 * 1000, // 1 hour
    keyPrefix: "invitations",
    useUserId: true,
  },

  /**
   * Invitation resend rate limit (3 resends per invitation per day)
   */
  INVITATION_RESEND: {
    max: 3,
    windowMs: 24 * 60 * 60 * 1000, // 24 hours
    keyPrefix: "invitation_resend",
    useUserId: false, // Use invitation ID as identifier
  },
} as const;
