import { vi } from "vitest";
import type { Response } from "express";
import type { HayLogger } from "@hay/plugin-sdk/types";

export const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as HayLogger;

/** A minimal Express response that records the status and JSON body. */
export function fakeResponse() {
  const out = { statusCode: 0, body: undefined as unknown };
  const response = {
    status(code: number) {
      out.statusCode = code;
      return response;
    },
    json(body: unknown) {
      out.body = body;
      return response;
    },
  };
  return { response: response as unknown as Response, out };
}

/** A TikTok API response: `{ code, message, request_id, data }`, HTTP 200 unless told otherwise. */
export function tiktokResponse(
  body: { code: number; message?: string; data?: unknown },
  status = 200,
): globalThis.Response {
  return new globalThis.Response(
    JSON.stringify({ message: "OK", request_id: "req-1", ...body }),
    { status, headers: { "content-type": "application/json" } },
  );
}
