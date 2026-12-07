import { describe, expect, it } from "vitest";
import { checkAccountName, vtexBaseUrl } from "./host.js";

describe("checkAccountName", () => {
  it("accepts a bare account name", () => {
    expect(checkAccountName(" mystore ")).toEqual({ account: "mystore" });
    expect(checkAccountName("my-store2")).toEqual({ account: "my-store2" });
  });

  it("points a pasted address at the account name to enter", () => {
    for (const pasted of [
      "https://mystore.myvtex.com/admin",
      "mystore.vtexcommercestable.com.br",
      "MyStore",
    ]) {
      const result = checkAccountName(pasted);
      expect("error" in result && result.error).toMatch(/"mystore"/);
    }
    expect(checkAccountName("")).toEqual({ error: "Enter your VTEX account name." });
  });
});

describe("vtexBaseUrl", () => {
  it("builds the stable or myvtex host", () => {
    expect(vtexBaseUrl("mystore", undefined)).toBe("https://mystore.vtexcommercestable.com.br");
    expect(vtexBaseUrl("mystore", "vtexcommercestable")).toBe(
      "https://mystore.vtexcommercestable.com.br",
    );
    expect(vtexBaseUrl("mystore", "myvtex")).toBe("https://mystore.myvtex.com");
  });
});
