import { describe, it, expect, jest, afterEach } from "@jest/globals";
import http from "http";
import type { AddressInfo } from "net";

/**
 * cappedPinnedFetch — a response from an organization's own endpoint is read up to
 * a fixed size and no further.
 */

// The address check refuses local targets; these tests are about the size limit only.
const pinnedInit = jest.fn<(init: RequestInit | undefined) => void>();
jest.mock("@server/utils/ssrf", () => ({
  ssrfPinnedFetch: (input: string, init?: RequestInit) => {
    pinnedInit(init);
    return fetch(input, init);
  },
}));

import { cappedPinnedFetch, ResponseTooLargeError } from "@server/utils/capped-fetch";

const MIB = 1024 * 1024;
const servers: http.Server[] = [];

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

afterEach(async () => {
  pinnedInit.mockClear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("cappedPinnedFetch", () => {
  it("stops reading a body that never ends once the limit is passed", async () => {
    let chunksWritten = 0;
    const chunk = Buffer.alloc(MIB, "a");
    const url = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const write = () => {
        if (res.destroyed || chunksWritten >= 64) return;
        chunksWritten += 1;
        if (res.write(chunk)) setImmediate(write);
        else res.once("drain", write);
      };
      write();
    });

    await expect(
      cappedPinnedFetch(2 * MIB)(url).then((response) => response.arrayBuffer()),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
    expect(chunksWritten).toBeLessThan(8);
  }, 10_000);

  it("refuses a response that declares a length over the limit", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { "content-length": String(3 * MIB) });
      res.write("partial");
    });
    await expect(cappedPinnedFetch(2 * MIB)(url)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("passes a response under the limit through unchanged, asking for an unencoded body", async () => {
    const url = await serve((req, res) => {
      res.writeHead(201, { "content-type": "application/json", "x-request-id": "r1" });
      res.end(
        JSON.stringify({
          encoding: req.headers["accept-encoding"],
          auth: req.headers.authorization,
        }),
      );
    });

    const response = await cappedPinnedFetch(2 * MIB)(url, {
      method: "POST",
      headers: { authorization: "Bearer k" },
      body: "{}",
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-request-id")).toBe("r1");
    await expect(response.json()).resolves.toEqual({ encoding: "identity", auth: "Bearer k" });
    expect(pinnedInit).toHaveBeenCalledWith(expect.objectContaining({ method: "POST" }));
  });

  it("keeps the headers of a Request input", async () => {
    const url = await serve((req, res) => {
      res.end(JSON.stringify({ encoding: req.headers["accept-encoding"], a: req.headers["x-a"] }));
    });
    const response = await cappedPinnedFetch(2 * MIB)(
      new Request(url, { headers: { "x-a": "1" } }),
    );
    await expect(response.json()).resolves.toEqual({ encoding: "identity", a: "1" });
  });
});
