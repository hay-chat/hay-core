/**
 * Sanitizes content to remove null bytes and other problematic characters
 * that can cause database encoding issues
 */
export function sanitizeContent(content: string): string {
  if (!content) return "";

  // Remove null bytes (0x00) which cause PostgreSQL UTF-8 encoding errors
  // eslint-disable-next-line no-control-regex
  let sanitized = content.replace(/\x00/g, "");

  // Remove other control characters except tab, newline, and carriage return
  // eslint-disable-next-line no-control-regex
  sanitized = sanitized.replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");

  // Collapse runs of 3+ blank lines into 2 (preserves markdown structure)
  sanitized = sanitized.replace(/\n{3,}/g, "\n\n");

  // Trim trailing whitespace on each line. A match may only start at the beginning
  // of a whitespace run, which keeps this linear.
  sanitized = sanitized.replace(/(?<![^\S\n])[^\S\n]+$/gm, "");

  sanitized = sanitized.trim();

  return sanitized;
}

/**
 * Sanitizes an object recursively, cleaning all string properties
 */
export function sanitizeObject<T>(obj: T): T {
  if (!obj || typeof obj !== "object") return obj;

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObject(item)) as T;
  }

  const sanitized: Record<string, unknown> = {};

  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const value = obj[key];

      if (typeof value === "string") {
        sanitized[key] = sanitizeContent(value);
      } else if (typeof value === "object" && value !== null) {
        sanitized[key] = sanitizeObject(value);
      } else {
        sanitized[key] = value;
      }
    }
  }

  return sanitized as T;
}
