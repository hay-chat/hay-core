import { describe, it, expect } from "vitest";
import { connectionError, readAccessToken } from "./connection.js";

const auth = (credentials: Record<string, unknown> | null) => ({
  get: () => (credentials ? { credentials } : null),
});

describe("readAccessToken", () => {
  it("reads the connected account's token and drops a copied Bearer prefix", () => {
    expect(readAccessToken(auth({ accessToken: "  Bearer abc.def " }))).toBe("abc.def");
  });

  it("is empty before the account is connected", () => {
    expect(readAccessToken(auth(null))).toBe("");
    expect(readAccessToken(auth({}))).toBe("");
  });
});

describe("connectionError", () => {
  it("tells the merchant what to do for each failure", () => {
    expect(connectionError(401)).toMatch(/Connect again/);
    expect(connectionError(403)).toMatch(/access to sales orders/);
    expect(connectionError(429)).toMatch(/3 per second/);
    expect(connectionError(500)).toBe("Bling answered with status 500. Try again later.");
  });
});
