import { vi } from "vitest";
import type { HayLogger, HayPluginStateAPI } from "@hay/plugin-sdk/types";
import type { RouteResponse } from "../http.js";

export const ACCOUNT_SID = `AC${"a".repeat(32)}`;
export const AUTH_TOKEN = "f".repeat(32);
export const API_KEY_SID = `SK${"b".repeat(32)}`;
export const SERVICE_SID = `MG${"c".repeat(32)}`;
export const OUR_NUMBER = "+15005550006";
export const CUSTOMER = "+5511912345678";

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
    send(body) {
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

/** In-memory plugin state. */
export function fakeState(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const state: HayPluginStateAPI = {
    get: vi.fn(async <T>(key: string) => (store.has(key) ? (store.get(key) as T) : null)),
    set: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
  return { state, store };
}

export interface TwilioCall {
  method: string;
  url: string;
  path: string;
  form: URLSearchParams;
  authorization: string;
}

/** A reply: a JSON body with a status, or a transport failure. */
export type TwilioReply =
  | { status: number; body: unknown; retryAfter?: string }
  | { networkError: string; code?: string }
  | { timeout: true };

export const ok = (body: unknown): TwilioReply => ({ status: 200, body });
export const created = (sid: string): TwilioReply => ({ status: 201, body: { sid, status: "queued" } });
export const fail = (status: number, code: number | undefined, message: string, retryAfter?: string): TwilioReply => ({
  status,
  body: { status, message, ...(code !== undefined ? { code } : {}) },
  retryAfter,
});

/**
 * fetch stub: each call takes the next reply queued for the first key that the
 * URL path ends with ("Messages.json", "IncomingPhoneNumbers.json", ".json" for the account…).
 */
export function twilioStub(replies: Record<string, TwilioReply[]>) {
  const calls: TwilioCall[] = [];
  const queues = Object.entries(replies).map(([key, list]) => [key, [...list]] as const);
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      method: init?.method ?? "GET",
      url: url.toString(),
      path: url.pathname,
      form: new URLSearchParams(String(init?.body ?? "")),
      authorization: headers.Authorization ?? "",
    });
    const queue = queues.find(([key]) => url.pathname.endsWith(key))?.[1];
    const reply = queue?.shift();
    if (!reply) throw new Error(`unexpected Twilio call: ${url.pathname}`);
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
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.retryAfter ? { "Retry-After": reply.retryAfter } : {},
    });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

export function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}
