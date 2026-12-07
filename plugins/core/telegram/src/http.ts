/**
 * The slice of the Express request/response the route handlers use. Keeps the
 * handlers testable with plain objects and free of an express dependency.
 */
export interface RouteRequest {
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
}

export interface RouteResponse {
  status(code: number): RouteResponse;
  json(body: unknown): unknown;
  setHeader(name: string, value: string): unknown;
}
