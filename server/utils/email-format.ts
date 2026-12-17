import { notificationLocale } from "@server/services/notification-locale";
import { safeTimeZone } from "./zoned-datetime";

interface FormatOptions {
  /** IANA zone; anything unknown is shown in UTC. */
  timeZone?: string | null;
  /** Add the time of day and the zone it is in. */
  withTime?: boolean;
}

/** The language the email itself is written in (see i18n/emails), as an Intl locale. */
function intlLocale(locale: string): string {
  const language = notificationLocale(locale);
  return language === "en" ? "en-GB" : language;
}

function toDate(value: Date | string): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** A date as a person reads it in an email: "16 December 2026", in the reader's language. */
export function formatEmailDate(
  value: Date | string,
  locale: string,
  { timeZone, withTime = false }: FormatOptions = {},
): string {
  const date = toDate(value);
  if (!date) return "";
  return new Intl.DateTimeFormat(intlLocale(locale), {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: safeTimeZone(timeZone),
    ...(withTime && { hour: "2-digit", minute: "2-digit", timeZoneName: "short" }),
  }).format(date);
}

/** "16 Dec", for the dated path in an email. */
export function formatEmailDay(
  value: Date | string,
  locale: string,
  timeZone?: string | null,
): string {
  const date = toDate(value);
  if (!date) return "";
  return new Intl.DateTimeFormat(intlLocale(locale), {
    day: "numeric",
    month: "short",
    timeZone: safeTimeZone(timeZone),
  }).format(date);
}

const BROWSERS: Array<[RegExp, string]> = [
  [/Edg(?:e|A|iOS)?\//, "Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

const SYSTEMS: Array<[RegExp, string]> = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/Mac OS X|Macintosh/, "macOS"],
  [/CrOS/, "ChromeOS"],
  [/Linux/, "Linux"],
];

/**
 * Where a request came from, for a security email: "Chrome, macOS, 81.2.69.160".
 * Leaves out what is not known; empty when nothing is.
 */
export function describeRequestOrigin(
  userAgent: string | null | undefined,
  ipAddress: string | null | undefined,
): string {
  const match = (list: Array<[RegExp, string]>) =>
    list.find(([pattern]) => pattern.test(userAgent ?? ""))?.[1];
  return [match(BROWSERS), match(SYSTEMS), ipAddress].filter(Boolean).join(", ");
}

/** Up to two letters for an avatar: "Ana Duarte" → "AD", "Oakline" → "O". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words.slice(0, 1);
  return letters.map((word) => [...word][0].toUpperCase()).join("");
}
