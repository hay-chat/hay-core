/**
 * A path without its trailing slashes, in linear time: `/\/+$/` alone rescans a
 * long run of slashes from each of its positions.
 */
export function stripTrailingSlashes(path: string): string {
  return path.replace(/(?<!\/)\/+$/, "");
}
