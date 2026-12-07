/**
 * The slice of the Express request/response the route handlers use. Keeps the
 * handlers testable with plain objects and free of an express dependency.
 */
export interface RouteRequest {
  body?: unknown;
  /** Exact request bytes, captured by the SDK runner's body parser. */
  rawBody?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface RouteResponse {
  status(code: number): RouteResponse;
  json(body: unknown): unknown;
  send(body: string): unknown;
  setHeader(name: string, value: string): unknown;
}

export function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
