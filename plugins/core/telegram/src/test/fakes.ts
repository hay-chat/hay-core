import { vi } from "vitest";
import type { HayLogger } from "@hay/plugin-sdk/types";
import type { RouteResponse } from "../http.js";

export function fakeLogger(): HayLogger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as HayLogger;
}

export function fakeResponse() {
  const out = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
  };
  const response: RouteResponse = {
    status(code) {
      out.statusCode = code;
      return response;
    },
    json(body) {
      out.body = body;
      return response;
    },
    setHeader(name, value) {
      out.headers[name] = value;
      return response;
    },
  };
  return { response, out };
}

/** A recorded Bot API call: method name and JSON body. */
export interface BotCall {
  method: string;
  body: Record<string, unknown>;
  url: string;
}

/** A Bot API reply: `{ ok: true, result }` or an error envelope with its HTTP status. */
export type BotReply =
  | { ok: true; result: unknown }
  | {
      ok: false;
      status: number;
      description: string;
      retryAfter?: number;
    }
  /** A transport failure; `code` becomes the error's `cause.code` (e.g. ECONNREFUSED). */
  | { networkError: string; code?: string }
  /** The call was aborted by its timeout signal. */
  | { timeout: true };

export const ok = (result: unknown): BotReply => ({ ok: true, result });
export const fail = (status: number, description: string, retryAfter?: number): BotReply => ({
  ok: false,
  status,
  description,
  retryAfter,
});

/** fetch stub answering each call with the next reply for its method. */
export function botApiStub(replies: Record<string, BotReply[]>) {
  const calls: BotCall[] = [];
  const queues = Object.fromEntries(Object.entries(replies).map(([k, v]) => [k, [...v]]));
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.slice(url.lastIndexOf("/") + 1);
    calls.push({ method, url, body: JSON.parse(String(init?.body ?? "{}")) });
    const reply = queues[method]?.shift();
    if (!reply) throw new Error(`unexpected Bot API call: ${method}`);
    if ("networkError" in reply) {
      throw Object.assign(new TypeError(reply.networkError), {
        cause: reply.code ? { code: reply.code } : undefined,
      });
    }
    if ("timeout" in reply) {
      throw Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      });
    }
    if (reply.ok) {
      return new Response(JSON.stringify({ ok: true, result: reply.result }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        ok: false,
        error_code: reply.status,
        description: reply.description,
        ...(reply.retryAfter !== undefined ? { parameters: { retry_after: reply.retryAfter } } : {}),
      }),
      { status: reply.status },
    );
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}
