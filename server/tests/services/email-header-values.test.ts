import { singleLine } from "@server/services/email.service";
import { limitsForPath } from "@server/lib/http-rate-limit";

describe("email header values", () => {
  it("keeps a subject on one line", () => {
    expect(singleLine("Ana\r\nBcc: someone@example.com asked a question")).toBe(
      "Ana Bcc: someone@example.com asked a question",
    );
    expect(singleLine("  plain subject ")).toBe("plain subject");
  });
});

describe("per-IP limits on public link and widget procedures", () => {
  it.each([
    "/v1/webchat.getAvailability",
    "/v1/privacy.confirmExport",
    "/v1/privacy.confirmDeletion",
    "/v1/privacy.getStatus",
    "/v1/privacy.cancelRequest",
  ])("%s counts against a bucket", (path) => {
    expect(limitsForPath(path).length).toBeGreaterThan(0);
  });
});
