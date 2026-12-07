import crypto from "crypto";
import { verifyHmacSha256, verifyTimestampedHmacSha256 } from "@server/lib/hmac-signature";

describe("verifyHmacSha256", () => {
  const body = Buffer.from('{"shop_domain":"x.myshopify.com"}');
  const sign = (encoding: "hex" | "base64", secret = "app-secret") =>
    crypto.createHmac("sha256", secret).update(body).digest(encoding);

  it("verifies a hex signature by default, with or without the sha256= prefix", () => {
    expect(verifyHmacSha256(body, sign("hex"), "app-secret")).toBe(true);
    expect(verifyHmacSha256(body, `sha256=${sign("hex")}`, "app-secret")).toBe(true);
    expect(verifyHmacSha256(body, sign("base64"), "app-secret")).toBe(false);
  });

  it("verifies a base64 signature when asked to", () => {
    expect(verifyHmacSha256(body, sign("base64"), "app-secret", "base64")).toBe(true);
    expect(verifyHmacSha256(body, sign("base64", "other"), "app-secret", "base64")).toBe(false);
    expect(verifyHmacSha256(body, sign("hex"), "app-secret", "base64")).toBe(false);
  });
});

describe("verifyTimestampedHmacSha256", () => {
  const body = Buffer.from('{"event":"im_receive_msg","user_openid":"biz-1"}');
  const now = new Date("2026-12-07T12:00:00Z");
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const sign = (timestamp: number | string, secret = "app-secret", payload: Buffer = body) =>
    crypto.createHmac("sha256", secret).update(`${timestamp}.`).update(payload).digest("hex");
  const verify = (header: string | undefined, key?: string, payload: Buffer = body) =>
    verifyTimestampedHmacSha256(payload, header, "app-secret", key, now);

  it("accepts t=,s= signed over `<t>.<raw body>`, in either order and hex case", () => {
    expect(verify(`t=${nowSeconds},s=${sign(nowSeconds)}`, "s")).toBe(true);
    expect(verify(`s=${sign(nowSeconds).toUpperCase()}, t=${nowSeconds}`, "s")).toBe(true);
  });

  it("defaults to the v1 key and accepts any matching entry (Stripe-style rotation)", () => {
    const good = sign(nowSeconds);
    const other = sign(nowSeconds, "old-secret");
    expect(verify(`t=${nowSeconds},v1=${other},v1=${good},v0=ignored`)).toBe(true);
    expect(verify(`t=${nowSeconds},s=${good}`)).toBe(false);
  });

  it("rejects a signature made with another secret", () => {
    expect(verify(`t=${nowSeconds},s=${sign(nowSeconds, "wrong")}`, "s")).toBe(false);
  });

  it("rejects a body that was changed after signing", () => {
    const header = `t=${nowSeconds},s=${sign(nowSeconds)}`;
    expect(verify(header, "s", Buffer.from(body.toString().replace("biz-1", "biz-2")))).toBe(false);
  });

  it("rejects a timestamp more than five minutes from now, either way", () => {
    for (const offset of [-301, 301]) {
      const t = nowSeconds + offset;
      expect(verify(`t=${t},s=${sign(t)}`, "s")).toBe(false);
    }
    for (const offset of [-300, 300]) {
      const t = nowSeconds + offset;
      expect(verify(`t=${t},s=${sign(t)}`, "s")).toBe(true);
    }
  });

  it("rejects an old signature presented with a fresh timestamp", () => {
    expect(verify(`t=${nowSeconds},s=${sign(nowSeconds - 3600)}`, "s")).toBe(false);
  });

  it("rejects malformed headers", () => {
    const signature = sign(nowSeconds);
    for (const header of [
      undefined,
      "",
      signature,
      `s=${signature}`,
      `t=${nowSeconds}`,
      `t=,s=${signature}`,
      `t=abc,s=${sign("abc")}`,
      `t=${nowSeconds}.5,s=${sign(`${nowSeconds}.5`)}`,
      `t=${nowSeconds},t=${nowSeconds},s=${signature}`,
      `t=${nowSeconds},s=${signature.slice(0, 40)}`,
      `t=${nowSeconds},s=not-hex`,
      `t=${nowSeconds},garbage,s=${signature}`,
    ]) {
      expect(verify(header, "s")).toBe(false);
    }
    expect(verifyTimestampedHmacSha256(body, `t=${nowSeconds},s=${signature}`, "", "s", now)).toBe(
      false,
    );
  });
});
