import { describe, it, expect } from "@jest/globals";
import { attributionSchema, attributionEventProperties } from "../../types/attribution.types";

describe("attributionSchema", () => {
  it("keeps the known fields and drops everything else", () => {
    expect(
      attributionSchema.parse({
        utm_source: " google ",
        utm_medium: "cpc",
        gclid: "TEST",
        email: "someone@example.com",
      }),
    ).toEqual({ utm_source: "google", utm_medium: "cpc", gclid: "TEST" });
  });

  it("rejects values that are too long or not text", () => {
    expect(attributionSchema.safeParse({ utm_term: "x".repeat(256) }).success).toBe(false);
    expect(attributionSchema.safeParse({ utm_source: 7 }).success).toBe(false);
  });
});

describe("attributionEventProperties", () => {
  it("puts the fields on the event and once on the person", () => {
    expect(attributionEventProperties({ utm_campaign: "test", fbclid: "F" })).toEqual({
      utm_campaign: "test",
      fbclid: "F",
      $set_once: { first_touch_utm_campaign: "test", first_touch_fbclid: "F" },
    });
  });

  it("adds nothing without attribution", () => {
    expect(attributionEventProperties(null)).toEqual({});
    expect(attributionEventProperties({})).toEqual({});
  });
});
