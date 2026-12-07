import { describe, expect, it } from "vitest";
import { MAX_SEGMENTS_PER_PART, normalizeForSms, segmentInfo, splitForSms } from "./segments.js";

describe("segmentInfo", () => {
  it("counts GSM-7 text: 160 in one segment, then 153 per segment", () => {
    expect(segmentInfo("a".repeat(160))).toEqual({ encoding: "GSM-7", units: 160, segments: 1 });
    expect(segmentInfo("a".repeat(161)).segments).toBe(2);
    expect(segmentInfo("a".repeat(306)).segments).toBe(2);
    expect(segmentInfo("a".repeat(307)).segments).toBe(3);
  });

  it("counts extension characters as two septets", () => {
    expect(segmentInfo("€".repeat(80))).toEqual({ encoding: "GSM-7", units: 160, segments: 1 });
    expect(segmentInfo("{".repeat(81)).segments).toBe(2);
  });

  it("switches to UCS-2 for Portuguese accents and emoji: 70, then 67 per segment", () => {
    expect(segmentInfo("ã".repeat(70))).toEqual({ encoding: "UCS-2", units: 70, segments: 1 });
    expect(segmentInfo("ã".repeat(71)).segments).toBe(2);
    expect(segmentInfo("ç".repeat(134)).segments).toBe(2);
    // An emoji is two UTF-16 code units.
    expect(segmentInfo("😀".repeat(35))).toEqual({ encoding: "UCS-2", units: 70, segments: 1 });
  });

  it("keeps GSM characters such as é, ñ and Ç in GSM-7", () => {
    expect(segmentInfo("Café Ñandù Ç").encoding).toBe("GSM-7");
  });
});

describe("normalizeForSms", () => {
  it("turns typographic look-alikes into GSM-7 so the message stays cheap", () => {
    const text = normalizeForSms("“Hi” — it’s here… • item one");
    expect(text).toBe('"Hi" - it\'s here... - item one');
    expect(segmentInfo(text).encoding).toBe("GSM-7");
  });

  it("drops invisible characters and collapses blank lines", () => {
    expect(normalizeForSms("a​b\r\n\r\n\r\n\r\nc  ")).toBe("ab\n\nc");
  });
});

describe("splitForSms", () => {
  const fitsLimit = (part: string) => segmentInfo(part).segments <= MAX_SEGMENTS_PER_PART;

  it("sends a short reply as one message", () => {
    expect(splitForSms("Your order shipped today.")).toEqual(["Your order shipped today."]);
  });

  it("returns nothing for empty text", () => {
    expect(splitForSms("  \n ")).toEqual([]);
  });

  it("splits a long GSM reply at paragraph boundaries, each part within the limit", () => {
    const paragraph = "This is a sentence about your order. ".repeat(10).trim();
    const parts = splitForSms([paragraph, paragraph, paragraph].join("\n\n"));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(fitsLimit)).toBe(true);
    expect(parts.every((part) => part.startsWith("This is"))).toBe(true);
  });

  it("uses UCS-2 sizes for Portuguese text and cuts at sentence ends", () => {
    const sentence = "Seu pedido já está a caminho e chega amanhã. ";
    const parts = splitForSms(sentence.repeat(20));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(fitsLimit)).toBe(true);
    expect(parts.every((part) => part.endsWith("amanhã."))).toBe(true);
  });

  it("measures each part on its own: one emoji does not make every part UCS-2", () => {
    const plain = "word ".repeat(110).trim();
    const parts = splitForSms(`${plain}\n\nThanks 😀`);
    expect(segmentInfo(parts[0]).encoding).toBe("GSM-7");
    expect(parts[parts.length - 1]).toContain("😀");
  });

  it("never loses text and never cuts inside a word or an emoji", () => {
    const words = Array.from({ length: 400 }, (_, i) => `w${i}😀`).join(" ");
    const parts = splitForSms(words);
    expect(parts.every(fitsLimit)).toBe(true);
    expect(parts.join(" ")).toBe(words);
  });

  it("hard-splits a run with no spaces (a very long link)", () => {
    const url = `https://store.test/${"x".repeat(1500)}`;
    const parts = splitForSms(url);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(fitsLimit)).toBe(true);
    expect(parts.join("")).toBe(url);
  });
});
