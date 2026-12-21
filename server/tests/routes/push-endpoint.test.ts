import { assertPushEndpoint } from "@server/routes/v1/notifications";

describe("push subscription endpoint", () => {
  it.each([
    "http://push.example.com/abc",
    "https://127.0.0.1/abc",
    "https://10.0.0.5:8443/abc",
    "https://169.254.169.254/abc",
    "https://[::1]/abc",
    "https://user:pass@8.8.8.8/abc",
  ])("refuses %s", async (endpoint) => {
    await expect(assertPushEndpoint(endpoint)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("accepts a public https address", async () => {
    await expect(assertPushEndpoint("https://8.8.8.8/abc")).resolves.toBeUndefined();
  });
});
