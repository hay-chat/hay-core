/**
 * How long a customer can stay silent before the AI checks in, and before it
 * closes the conversation. A channel plugin declares this in its package.json
 * (`hay-plugin.inactivity`); webchat, the one channel core owns, uses
 * WEB_INACTIVITY. Channels that declare nothing use the
 * CONVERSATION_INACTIVITY_INTERVAL env value as the close delay and half of
 * it as the check-in.
 *
 * After `warningMinutes` the AI checks in (omitted = no check-in), after
 * `closeMinutes` it closes with a sign-off, and after twice that it closes
 * silently.
 *
 * An organization can change the close time per channel
 * (`settings.conversationCloseMinutes`), up to MAX_CLOSE_MINUTES. Nothing waits
 * longer than that, whether declared by a plugin or set by an organization.
 */
export interface InactivityTiming {
  warningMinutes?: number;
  closeMinutes: number;
}

/** Three days: the longest a silent conversation stays open, on any channel. */
export const MAX_CLOSE_MINUTES = 3 * 24 * 60;

export const INACTIVITY_MINUTES_LIMITS = { min: 1, max: MAX_CLOSE_MINUTES } as const;

export const WEB_INACTIVITY: InactivityTiming = { warningMinutes: 15, closeMinutes: 30 };

export function isValidCloseMinutes(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= INACTIVITY_MINUTES_LIMITS.min &&
    n <= INACTIVITY_MINUTES_LIMITS.max
  );
}

export function isValidInactivityTiming(value: unknown): value is InactivityTiming {
  if (!value || typeof value !== "object") return false;
  const { warningMinutes, closeMinutes } = value as Partial<InactivityTiming>;
  const inRange = isValidCloseMinutes;
  if (!inRange(closeMinutes)) return false;
  return warningMinutes === undefined || (inRange(warningMinutes) && warningMinutes < closeMinutes);
}

export interface InactivityThresholds {
  /** null = this channel gets no check-in before the close. */
  warningMs: number | null;
  closeMs: number;
  silentCloseMs: number;
}

/**
 * The organization's close time for a channel, or undefined when it kept the
 * channel's default (or the stored value is out of range).
 */
export function orgCloseMinutes(
  settings: { conversationCloseMinutes?: Record<string, number> } | null | undefined,
  channel: string,
): number | undefined {
  const minutes = settings?.conversationCloseMinutes?.[channel];
  return isValidCloseMinutes(minutes) ? minutes : undefined;
}

/**
 * The channel's declared timing, else the env interval (check-in at half).
 * An organization's close time replaces the channel's; the channel's check-in
 * stays only while it still comes before the close.
 */
export function resolveInactivityThresholds(
  timing: InactivityTiming | undefined,
  fallbackCloseMs: number,
  closeMinutesOverride?: number,
): InactivityThresholds {
  const channel = timing
    ? {
        warningMs: timing.warningMinutes === undefined ? null : timing.warningMinutes * 60_000,
        closeMs: timing.closeMinutes * 60_000,
      }
    : { warningMs: fallbackCloseMs / 2, closeMs: fallbackCloseMs };
  if (closeMinutesOverride === undefined) {
    return { ...channel, silentCloseMs: channel.closeMs * 2 };
  }
  const closeMs = closeMinutesOverride * 60_000;
  return {
    warningMs: channel.warningMs !== null && channel.warningMs < closeMs ? channel.warningMs : null,
    closeMs,
    silentCloseMs: closeMs * 2,
  };
}
