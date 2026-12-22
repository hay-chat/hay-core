import { z } from "zod";

/**
 * First-touch ad attribution: the campaign that first brought the person who signed up
 * to the operator's website. The operator's onboarding service sends it with
 * `internal.users.register`; it is stored on the organization and added to the
 * activation event (`trial_activated`).
 *
 * Campaign labels (utm_*) describe a campaign. Click IDs (gclid, ...) identify one ad
 * click; the operator only sends them for people who consented to marketing cookies.
 * Core stores what it is given and never reads these from a request of its own.
 */
export const ATTRIBUTION_FIELDS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "gclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "click_source",
  "landing_page",
  "referrer",
  "captured_at",
] as const;

export type AttributionField = (typeof ATTRIBUTION_FIELDS)[number];
export type FirstTouchAttribution = Partial<Record<AttributionField, string>>;

const value = z.string().trim().min(1).max(255).optional();

/** Unknown keys are dropped, so nothing but these fields can be stored. */
export const attributionSchema = z.object(
  Object.fromEntries(ATTRIBUTION_FIELDS.map((field) => [field, value])) as Record<
    AttributionField,
    typeof value
  >,
);

/**
 * PostHog properties for an event: the fields themselves, plus the same values written
 * once to the person as `first_touch_*`.
 */
export function attributionEventProperties(
  attribution: FirstTouchAttribution | null | undefined,
): Record<string, unknown> {
  if (!attribution) return {};
  const fields: Record<string, string> = {};
  const person: Record<string, string> = {};
  for (const field of ATTRIBUTION_FIELDS) {
    const fieldValue = attribution[field];
    if (typeof fieldValue !== "string" || !fieldValue) continue;
    fields[field] = fieldValue;
    person[`first_touch_${field}`] = fieldValue;
  }
  if (Object.keys(fields).length === 0) return {};
  return { ...fields, $set_once: person };
}
