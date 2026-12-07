/**
 * SMS sizing (https://www.twilio.com/docs/glossary/what-sms-character-limit):
 *
 *   - GSM-7: 160 characters in one segment, 153 per segment once concatenated.
 *     Characters of the extension table (^ { } \ [ ~ ] | € and form feed) take
 *     two septets.
 *   - UCS-2 (any character outside GSM-7: most accented Portuguese letters,
 *     emoji…): 70 UTF-16 code units in one segment, 67 per segment.
 *   - Twilio accepts a Body of up to 1,600 characters and splits it into
 *     segments the handset reassembles; each segment is billed.
 *
 * A reply is first normalised (typographic quotes, dashes, bullets and odd
 * spaces become their GSM-7 equivalents, as Twilio's Smart Encoding does), so
 * one curly quote does not turn a whole message into UCS-2 and triple its
 * cost. It is then cut into parts of at most MAX_SEGMENTS_PER_PART segments,
 * each sent as its own Twilio message, preferring paragraph, then line, then
 * sentence, then word boundaries. A part is measured on its own, so an emoji
 * only makes its own part UCS-2.
 */

/**
 * Segments one Twilio message may use: 612 GSM-7 or 268 UCS-2 characters.
 * Well inside Twilio's 1,600-character Body limit, and short enough that a
 * long answer goes out as several readable texts instead of one wall.
 */
export const MAX_SEGMENTS_PER_PART = 4;

const GSM_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXTENDED = "\f^{}\\[~]|€";

const BASIC = new Set(Array.from(GSM_BASIC));
const EXTENDED = new Set(Array.from(GSM_EXTENDED));

/** Look-alikes replaced by their GSM-7 form before sizing (Smart Encoding style). */
const REPLACEMENTS: Array<[RegExp, string]> = [
  [/[‘’‚‛′´`]/g, "'"],
  [/[“”„‟″«»]/g, '"'],
  [/[‐-―−]/g, "-"],
  [/…/g, "..."],
  [/[•·‣⁃◦]/g, "-"],
  [/[  -   　\t]/g, " "],
  [/[​-‍⁠﻿­]/g, ""],
];

export function normalizeForSms(text: string): string {
  let out = text.replace(/\r\n?/g, "\n");
  for (const [pattern, replacement] of REPLACEMENTS) out = out.replace(pattern, replacement);
  return out
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface SegmentInfo {
  encoding: "GSM-7" | "UCS-2";
  /** Septets (GSM-7) or UTF-16 code units (UCS-2). */
  units: number;
  segments: number;
}

export function segmentInfo(text: string): SegmentInfo {
  let septets = 0;
  for (const char of text) {
    if (BASIC.has(char)) septets += 1;
    else if (EXTENDED.has(char)) septets += 2;
    else {
      const units = text.length;
      return { encoding: "UCS-2", units, segments: units <= 70 ? 1 : Math.ceil(units / 67) };
    }
  }
  return {
    encoding: "GSM-7",
    units: septets,
    segments: septets === 0 ? 0 : septets <= 160 ? 1 : Math.ceil(septets / 153),
  };
}

function fits(text: string, maxSegments: number): boolean {
  return segmentInfo(text).segments <= maxSegments;
}

/** Boundaries tried in order: paragraph, line, sentence end, any whitespace. */
const BOUNDARIES = [/\n{2,}/g, /\n/g, /(?<=[.!?:;])\s+/g, /\s+/g];

/** `text` cut after each boundary match; the pieces concatenate back to `text`. */
function piecesAt(text: string, boundary: RegExp): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (const match of text.matchAll(boundary)) {
    const end = (match.index ?? 0) + match[0].length;
    if (end > start) pieces.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) pieces.push(text.slice(start));
  return pieces;
}

/** Last resort for a run with no boundary (a very long URL): cut between characters. */
function hardSplit(text: string, maxSegments: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const char of text) {
    if (current && !fits(current + char, maxSegments)) {
      parts.push(current);
      current = "";
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function splitFrom(text: string, level: number, maxSegments: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (fits(trimmed, maxSegments)) return [trimmed];
  if (level >= BOUNDARIES.length) return hardSplit(trimmed, maxSegments);

  const parts: string[] = [];
  let current = "";
  for (const piece of piecesAt(trimmed, BOUNDARIES[level])) {
    if (fits((current + piece).trim(), maxSegments)) {
      current += piece;
      continue;
    }
    if (current.trim()) parts.push(current.trim());
    if (fits(piece.trim(), maxSegments)) {
      current = piece;
    } else {
      parts.push(...splitFrom(piece, level + 1, maxSegments));
      current = "";
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** The reply as SMS-sized message bodies, in order. Empty text gives no parts. */
export function splitForSms(text: string, maxSegments: number = MAX_SEGMENTS_PER_PART): string[] {
  return splitFrom(normalizeForSms(text), 0, maxSegments);
}
