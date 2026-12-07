import { describe, expect, it } from "vitest";
import { expectedSignature, formValue, isValidSignature, parseForm } from "./signature.js";

// Twilio's documented example (webhooks security guide): token 12345.
const DOC_URL = "https://mycompany.com/myapp.php?foo=1&bar=2";
const DOC_BODY =
  "CallSid=CA1234567890ABCDE&Caller=%2B12349013030&Digits=1234&From=%2B12349013030&To=%2B18005551212";
const DOC_SIGNATURE = "0/KCTR6DLpKmkAf8muzZqo1nDgQ=";

describe("Twilio signatures", () => {
  it("matches Twilio's documented example", () => {
    expect(expectedSignature("12345", DOC_URL, parseForm(DOC_BODY))).toBe(DOC_SIGNATURE);
    expect(isValidSignature("12345", DOC_SIGNATURE, DOC_URL, parseForm(DOC_BODY))).toBe(true);
  });

  it("does not depend on the order the parameters were posted in", () => {
    const shuffled = DOC_BODY.split("&").reverse().join("&");
    expect(isValidSignature("12345", DOC_SIGNATURE, DOC_URL, parseForm(shuffled))).toBe(true);
  });

  it("rejects a changed parameter, URL, token or signature", () => {
    const tampered = DOC_BODY.replace("Digits=1234", "Digits=9999");
    expect(isValidSignature("12345", DOC_SIGNATURE, DOC_URL, parseForm(tampered))).toBe(false);
    expect(isValidSignature("12345", DOC_SIGNATURE, `${DOC_URL}&x=1`, parseForm(DOC_BODY))).toBe(false);
    expect(isValidSignature("54321", DOC_SIGNATURE, DOC_URL, parseForm(DOC_BODY))).toBe(false);
    expect(isValidSignature("12345", "", DOC_URL, parseForm(DOC_BODY))).toBe(false);
    expect(isValidSignature("12345", "AAAA", DOC_URL, parseForm(DOC_BODY))).toBe(false);
  });

  it("accepts the URL with or without the default port, as twilio-node does", () => {
    const withPort = "https://mycompany.com:443/myapp.php?foo=1&bar=2";
    const signedWithPort = expectedSignature("12345", withPort, parseForm(DOC_BODY));
    expect(isValidSignature("12345", signedWithPort, DOC_URL, parseForm(DOC_BODY))).toBe(true);
  });

  it("decodes form values (+ and %20 are spaces) before signing", () => {
    const params = parseForm("Body=Where+is%20my+order%3F&From=%2B5511912345678");
    expect(formValue(params, "Body")).toBe("Where is my order?");
    const signature = expectedSignature("t", "https://h.test/w", params);
    expect(signature).toBe(
      expectedSignature("t", "https://h.test/w", new Map([
        ["Body", ["Where is my order?"]],
        ["From", ["+5511912345678"]],
      ])),
    );
  });

  it("signs each distinct value of a repeated parameter, sorted", () => {
    const a = parseForm("Tag=b&Tag=a&Tag=b");
    const b = parseForm("Tag=a&Tag=b");
    expect(expectedSignature("t", "https://h.test/w", a)).toBe(
      expectedSignature("t", "https://h.test/w", b),
    );
  });
});
