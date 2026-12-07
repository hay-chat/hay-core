/**
 * Minimal, safe dot-path getter. No code execution. Traverses plain object
 * properties only; returns undefined on any missing/non-object segment.
 */
export function getPath(source: unknown, path: string): unknown {
  if (source === null || source === undefined) {
    return undefined;
  }
  const segments = path.split(".");
  let current: unknown = source;
  for (const segment of segments) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
    if (current === undefined) {
      return undefined;
    }
  }
  return current;
}
