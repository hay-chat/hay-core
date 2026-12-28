import type { NextFunction, Request, Response } from "express";
import { rateLimitIp } from "@server/lib/client-ip";
import { rateLimitService } from "@server/services/rate-limit.service";

/**
 * Per-IP request ceilings for unauthenticated HTTP surfaces, checked before
 * any route runs. They are coarse caps on request volume from one address;
 * the finer per-procedure limits (public widget, auth) still apply on top.
 * While Redis is unavailable the counts are per process.
 */
const HTTP_IP_LIMITS: Array<{ prefix: string; bucket: string; max: number }> = [
  // Each upload is buffered and parsed in memory, so it gets a lower ceiling.
  { prefix: "/v1/publicConversations.sendAttachment", bucket: "public-attachments", max: 60 },
  { prefix: "/v1/publicConversations", bucket: "public-conversations", max: 600 },
  { prefix: "/v1/webchat.getPublicConfig", bucket: "webchat-config", max: 600 },
  { prefix: "/v1/webchat.getAvailability", bucket: "webchat-config", max: 600 },
  { prefix: "/v1/media", bucket: "media", max: 600 },
  // Includes provider webhooks (/v1/plugins/<id>/webhook), which arrive from a
  // few addresses in bursts; keep this high.
  { prefix: "/v1/plugins", bucket: "plugins", max: 3000 },
  // Plugin thumbnails, public files and signed UI bundles, read from disk per request.
  { prefix: "/plugins/", bucket: "plugin-assets", max: 1200 },
  // Public procedures and callbacks that look up a token or state from a link.
  { prefix: "/v1/invitations.getInvitationByToken", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/invitations.acceptInvitation", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/invitations.declineInvitation", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/teamQuestions.byToken", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/teamQuestions.answerByToken", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/notifications.rotatePush", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/privacy.confirmExport", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/privacy.confirmDeletion", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/privacy.getStatus", bucket: "link-tokens", max: 120 },
  { prefix: "/v1/privacy.cancelRequest", bucket: "link-tokens", max: 120 },
  { prefix: "/oauth/callback", bucket: "oauth-callback", max: 60 },
  { prefix: "/github/callback", bucket: "oauth-callback", max: 60 },
  // The MCP server and its sign-in. Hosted MCP apps reach Hay from a few
  // shared addresses, so these stay high; each connection has its own quota
  // in routes/mcp.ts. The first prefix also covers the dashboard's
  // mcpConnections procedures, which is harmless at this ceiling.
  { prefix: "/v1/mcp", bucket: "mcp", max: 3000 },
  { prefix: "/v1/oauth/", bucket: "mcp-oauth", max: 600 },
  { prefix: "/.well-known/oauth-", bucket: "mcp-oauth", max: 600 },
];
const WINDOW_SECONDS = 60;

/** How long clients should wait after a request refused because a dependency is down. */
const UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

/** tRPC response metadata: every 503 tells the client when to retry. */
export function trpcRetryAfterMeta({
  errors,
}: {
  errors: ReadonlyArray<{ code: string }>;
}): { headers: Record<string, string> } | Record<string, never> {
  return errors.some((error) => error.code === "SERVICE_UNAVAILABLE")
    ? { headers: { "Retry-After": String(UNAVAILABLE_RETRY_AFTER_SECONDS) } }
    : {};
}

/** Limited procedures one batched request may carry; each one counts against its bucket. */
const MAX_LIMITED_PROCEDURES_PER_REQUEST = 20;

type HttpIpLimit = (typeof HTTP_IP_LIMITS)[number];

/**
 * The limits a request counts against. A tRPC batch joins its procedures with
 * commas in one path ("/v1/a.x,b.y"), so each procedure is matched on its own.
 */
export function limitsForPath(path: string): HttpIpLimit[] {
  // Express matches mounts in any case, so the limits do too.
  const lower = path.toLowerCase();
  const paths = lower.startsWith("/v1/")
    ? lower
        .slice("/v1/".length)
        .split(",")
        .map((procedure) => `/v1/${procedure}`)
    : [lower];
  return paths.flatMap(
    (part) => HTTP_IP_LIMITS.find(({ prefix }) => part.startsWith(prefix.toLowerCase())) ?? [],
  );
}

/** Procedure names joined by commas: no extra segments, escapes or trailing slash. */
const CANONICAL_TRPC_PATH = /^\/[A-Za-z0-9_.]+(,[A-Za-z0-9_.]+)*$/;

/**
 * Goes on "/v1" directly before the tRPC handler. tRPC decodes the last path
 * segment, while the limits and CORS rules read the path as sent, so only the
 * spelling both read the same way is accepted.
 */
export function rejectNonCanonicalTrpcPath(req: Request, res: Response, next: NextFunction): void {
  if (!req.originalUrl.startsWith("/v1/") || !CANONICAL_TRPC_PATH.test(req.path)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
}

export async function httpIpRateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const limits = req.method === "OPTIONS" ? [] : limitsForPath(req.path);
  if (limits.length === 0) {
    next();
    return;
  }
  if (limits.length > MAX_LIMITED_PROCEDURES_PER_REQUEST) {
    res.status(429).json({ error: "Too many requests" });
    return;
  }

  for (const limit of limits) {
    const result = await rateLimitService.checkKeyRateLimit(
      `http:${limit.bucket}:ip:${rateLimitIp(req.ip ?? "unknown")}`,
      limit.max,
      WINDOW_SECONDS,
    );
    if (result.limited) {
      const retryAfter = Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({ error: "Too many requests" });
      return;
    }
  }
  next();
}
