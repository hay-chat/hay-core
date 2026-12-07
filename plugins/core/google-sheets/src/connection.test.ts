import { describe, expect, it } from "vitest";
import {
  checkSpreadsheet,
  findOrCreateSpreadsheet,
  spreadsheetIdFrom,
  tabList,
  tabsOfColumnLines,
} from "./connection.js";

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function stub(replies: Array<{ status?: number; body?: unknown }>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const reply = replies.shift() ?? { status: 500 };
    const status = reply.status ?? 200;
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("spreadsheetIdFrom", () => {
  it("reads a Sheets URL or a bare id", () => {
    expect(spreadsheetIdFrom("https://docs.google.com/spreadsheets/d/1AbC_dEf-123456789012345/edit#gid=0")).toBe(
      "1AbC_dEf-123456789012345",
    );
    expect(spreadsheetIdFrom(" 1AbC_dEf-123456789012345 ")).toBe("1AbC_dEf-123456789012345");
    expect(spreadsheetIdFrom("")).toBeNull();
    expect(() => spreadsheetIdFrom("my sheet")).toThrow(/not a Google Sheets link/);
  });
});

describe("settings lists", () => {
  it("splits tabs and the tabs of column lines", () => {
    expect(tabList("Orders\n Requests ;Prices")).toEqual(["Orders", "Requests", "Prices"]);
    expect(tabsOfColumnLines("Orders: Phone, Notes\nBookings: Notes")).toEqual(["Orders", "Bookings"]);
  });
});

describe("findOrCreateSpreadsheet", () => {
  it("reuses the oldest spreadsheet Hay.chat created", async () => {
    const { calls, fetchImpl } = stub([
      {
        body: {
          files: [
            { id: "new", createdTime: "2026-12-01T00:00:00Z" },
            { id: "old", createdTime: "2026-11-01T00:00:00Z" },
          ],
        },
      },
    ]);
    expect(await findOrCreateSpreadsheet("tok", fetchImpl)).toEqual({ id: "old", created: false });
    expect(calls).toHaveLength(1);
    const q = new URL(calls[0].url).searchParams.get("q");
    expect(q).toContain("appProperties has { key='hayChatSheet' and value='customer-service' }");
    expect(q).toContain("trashed = false");
  });

  it("creates one with a starter tab and marks it", async () => {
    const { calls, fetchImpl } = stub([
      { body: { files: [] } },
      { body: { spreadsheetId: "s1" } },
      { body: { id: "s1" } },
    ]);
    expect(await findOrCreateSpreadsheet("tok", fetchImpl)).toEqual({ id: "s1", created: true });
    expect(calls[1]).toMatchObject({ method: "POST", url: "https://sheets.googleapis.com/v4/spreadsheets" });
    expect(JSON.stringify(calls[1].body)).toContain('"title":"Requests"');
    expect(calls[2]).toMatchObject({
      method: "PATCH",
      url: "https://www.googleapis.com/drive/v3/files/s1?fields=id",
      body: { appProperties: { hayChatSheet: "customer-service" } },
    });
  });

  it("explains a rejected connection", async () => {
    const { fetchImpl } = stub([{ status: 401, body: {} }]);
    await expect(findOrCreateSpreadsheet("tok", fetchImpl)).rejects.toThrow(/Connect again/);
  });
});

describe("checkSpreadsheet", () => {
  const meta = {
    properties: { title: "Hay.chat customer service" },
    sheets: [{ properties: { title: "Requests" } }, { properties: { title: "Orders" } }],
  };

  it("passes when every tab exists (any case)", async () => {
    const { fetchImpl } = stub([{ body: meta }]);
    expect(await checkSpreadsheet("tok", "s1", ["requests", "Orders"], fetchImpl)).toBe(
      "Hay.chat customer service",
    );
  });

  it("names the missing tabs", async () => {
    const { fetchImpl } = stub([{ body: meta }]);
    await expect(checkSpreadsheet("tok", "s1", ["Orders", "Bookings"], fetchImpl)).rejects.toThrow(
      /no tab called "Bookings"/,
    );
  });

  it("explains that only Hay.chat's own spreadsheets can be opened", async () => {
    const { fetchImpl } = stub([{ status: 404, body: {} }]);
    await expect(checkSpreadsheet("tok", "theirs", [], fetchImpl)).rejects.toThrow(
      /can only open spreadsheets it created/,
    );
  });
});
