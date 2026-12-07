/**
 * The connection test the merchant sees when connecting, and the OAuth request
 * shape Google needs to hand out a refresh token.
 */
import { describe, it, expect } from "vitest";
import { AUTHORIZATION_PARAMS, OAUTH_SCOPES, calendarList, checkCalendars } from "./connection.js";

function fakeFetch(answers: Record<string, { status: number; body?: unknown }>) {
  const urls: string[] = [];
  const impl = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    const id = decodeURIComponent(url.split("/calendarList/")[1] ?? "");
    const answer = answers[id] ?? { status: 404 };
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
    });
  }) as typeof fetch;
  return { impl, urls };
}

describe("OAuth request", () => {
  it("asks for offline access with fresh consent, so Google returns a refresh token", () => {
    expect(AUTHORIZATION_PARAMS).toMatchObject({ access_type: "offline", prompt: "consent" });
  });

  it("asks only for the narrow Calendar scopes, never full calendar access", () => {
    expect(OAUTH_SCOPES).toEqual([
      "https://www.googleapis.com/auth/calendar.events.owned",
      "https://www.googleapis.com/auth/calendar.events.freebusy",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    ]);
    expect(OAUTH_SCOPES).not.toContain("https://www.googleapis.com/auth/calendar");
  });
});

describe("calendarList", () => {
  it("splits on commas and new lines", () => {
    expect(calendarList(" primary, team@group.calendar.google.com\nrui@x.com ,")).toEqual([
      "primary",
      "team@group.calendar.google.com",
      "rui@x.com",
    ]);
    expect(calendarList(undefined)).toEqual([]);
  });
});

describe("checkCalendars", () => {
  it("checks the main calendar when none is configured", async () => {
    const { impl, urls } = fakeFetch({
      primary: { status: 200, body: { summary: "Ana", accessRole: "owner" } },
    });
    await expect(checkCalendars("tok", [], impl)).resolves.toEqual(["Ana"]);
    expect(urls).toEqual(["https://www.googleapis.com/calendar/v3/users/me/calendarList/primary"]);
  });

  it("accepts owned calendars and returns their names", async () => {
    const { impl } = fakeFetch({
      "a@x.com": {
        status: 200,
        body: { summary: "Room A", summaryOverride: "Sala A", accessRole: "owner" },
      },
      "b@x.com": { status: 200, body: { summary: "Room B", accessRole: "owner" } },
    });
    await expect(checkCalendars("tok", ["a@x.com", "b@x.com"], impl)).resolves.toEqual([
      "Sala A",
      "Room B",
    ]);
  });

  it("refuses a calendar the account cannot own-write", async () => {
    const { impl } = fakeFetch({
      "team@x.com": { status: 200, body: { summary: "Team", accessRole: "writer" } },
    });
    await expect(checkCalendars("tok", ["team@x.com"], impl)).rejects.toThrow(
      /does not own "Team"/,
    );
  });

  it.each([
    [401, /Click Connect again/],
    [403, /tick every permission/],
    [404, /not in the connected Google account/],
    [500, /status 500/],
  ])("explains HTTP %i", async (status, message) => {
    const { impl } = fakeFetch({ primary: { status } });
    await expect(checkCalendars("tok", ["primary"], impl)).rejects.toThrow(message);
  });

  it("explains a network failure", async () => {
    const impl = (async () => {
      throw new Error("ENOTFOUND");
    }) as unknown as typeof fetch;
    await expect(checkCalendars("tok", ["primary"], impl)).rejects.toThrow(
      /Could not reach Google Calendar: ENOTFOUND/,
    );
  });
});
