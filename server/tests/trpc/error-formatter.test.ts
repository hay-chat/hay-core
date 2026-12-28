import { describe, it, expect, jest } from "@jest/globals";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { QueryFailedError } from "typeorm";

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  currentRequestId: () => "req-1",
}));

import { t } from "@server/trpc/init";

const failures: Record<string, () => Error> = {
  query: () => new QueryFailedError("SELECT 1", [], new Error('relation "secrets" does not exist')),
  system: () =>
    Object.assign(new Error("ENOENT: no such file or directory, open '/srv/app/x'"), {
      errno: -2,
      code: "ENOENT",
      syscall: "open",
    }),
  plain: () => new Error("Agent is not configured"),
  explicit: () => new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not save" }),
};

const router = t.router(
  Object.fromEntries(
    Object.entries(failures).map(([name, failure]) => [
      name,
      t.procedure.query(() => {
        throw failure();
      }),
    ]),
  ),
);

async function call(path: string): Promise<{ message: string; data: { requestId?: string } }> {
  const response = await fetchRequestHandler({
    endpoint: "/trpc",
    req: new Request(`http://localhost/trpc/${path}`),
    router,
    createContext: () => ({}) as never,
  });
  const body = (await response.json()) as {
    error: { message: string; data: { requestId?: string } };
  };
  return body.error;
}

describe("tRPC error formatter", () => {
  it.each(["query", "system"])("hides the message of an unhandled %s error", async (path) => {
    const error = await call(path);

    expect(error.message).toBe("Internal server error");
    expect(error.data.requestId).toBe("req-1");
  });

  it.each([
    ["plain", "Agent is not configured"],
    ["explicit", "Could not save"],
  ])("keeps the message of a %s error", async (path, message) => {
    expect((await call(path)).message).toBe(message);
  });
});
