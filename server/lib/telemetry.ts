import { PostHog } from "posthog-node";
import { config } from "@server/config/env";
import { createLogger } from "@server/lib/logger";
import { redactString } from "@server/lib/logger/redaction";

const logger = createLogger("telemetry");

/**
 * Server-side telemetry: error reports and a few product activation events.
 *
 * Entirely opt-in: without POSTHOG_KEY the client is never constructed and every
 * exported function returns immediately, so local development and self-hosted
 * installs run with no PostHog dependency and no outbound requests.
 */
let client: PostHog | null = null;

export function isTelemetryEnabled(): boolean {
  return client !== null;
}

export function initTelemetry(): void {
  if (client) {
    return;
  }

  if (!config.posthog.key) {
    logger.debug("POSTHOG_KEY not set — server telemetry disabled");
    return;
  }

  client = new PostHog(config.posthog.key, {
    host: config.posthog.host,
    // Errors are low-volume and we want them promptly, but still batched enough
    // that a burst of failures doesn't turn into a request per error.
    flushAt: 20,
    flushInterval: 10_000,
  });

  logger.info({ host: config.posthog.host }, "Server telemetry enabled");
}

export interface ExceptionContext {
  /** Authenticated user id, when the request got far enough to have one. */
  userId?: string | null;
  organizationId?: string | null;
  /** Free-form tags — must never contain request input or customer data. */
  properties?: Record<string, unknown>;
}

/**
 * An error safe to send to a third party: messages and stacks can quote input
 * (an email in a database error, a token in a failed request).
 */
export function redactedError(error: unknown): Error {
  if (!(error instanceof Error)) {
    return new Error(typeof error === "string" ? redactString(error) : "Non-Error exception");
  }
  const redacted = new Error(redactString(error.message));
  redacted.name = error.name;
  redacted.stack = error.stack ? redactString(error.stack) : undefined;
  return redacted;
}

/**
 * Report a server-side error to PostHog.
 *
 * Never throws and never blocks the caller: telemetry must not be able to turn a
 * handled error into a second failure. Events are queued and flushed in the
 * background, then drained by {@link shutdownTelemetry}.
 */
export function captureException(error: unknown, context: ExceptionContext = {}): void {
  if (!client) {
    return;
  }

  try {
    client.captureException(redactedError(error), {
      distinctId: context.userId ?? undefined,
      properties: {
        ...context.properties,
        // Distinguishes backend issues from browser ones in the shared project.
        source: "server",
        environment: config.env,
        ...(context.organizationId ? { organization_id: context.organizationId } : {}),
      },
    });
  } catch (telemetryError) {
    logger.warn({ err: telemetryError }, "Failed to report exception to PostHog");
  }
}

export interface EventContext {
  /** The user who did it. Opaque id only: never an email or a name. */
  userId: string;
  organizationId: string;
  /** Ids, plugin names and flags only — never request input or customer data. */
  properties?: Record<string, unknown>;
}

/**
 * Record a product event (e.g. a workspace's first published playbook) in PostHog.
 *
 * Same rules as {@link captureException}: a no-op without POSTHOG_KEY, never
 * throws, never blocks the caller. Sent from the server so ad blockers can't
 * drop it, and grouped by organization like the dashboard's own events.
 */
export function captureEvent(event: string, context: EventContext): void {
  if (!client) {
    return;
  }

  try {
    client.capture({
      distinctId: context.userId,
      event,
      groups: { organization: context.organizationId },
      properties: {
        ...context.properties,
        source: "server",
        environment: config.env,
      },
    });
  } catch (telemetryError) {
    logger.warn({ err: telemetryError, event }, "Failed to send event to PostHog");
  }
}

/** Flush anything still queued. Safe to call when telemetry was never enabled. */
export async function shutdownTelemetry(): Promise<void> {
  if (!client) {
    return;
  }

  try {
    await client.shutdown();
  } catch (error) {
    logger.warn({ err: error }, "Failed to flush telemetry on shutdown");
  } finally {
    client = null;
  }
}
