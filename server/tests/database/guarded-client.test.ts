import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import net from "net";
import { Pool, type PoolConfig } from "pg";
import { guardedClient } from "@server/database/guarded-client";

/** Postgres wire messages: AuthenticationOk + ReadyForQuery, and an empty query's answer. */
const LOGIN_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);
const EMPTY_RESULT = Buffer.from([0x49, 0, 0, 0, 4, 0x5a, 0, 0, 0, 5, 0x49]);

describe("guardedClient", () => {
  let server: net.Server;
  let pool: Pool;
  let answering: boolean;
  let logins: number;
  const sockets = new Set<net.Socket>();

  beforeEach(async () => {
    answering = true;
    logins = 0;
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.once("data", () => {
        logins++;
        socket.write(LOGIN_OK);
        // A server that went away keeps the connection open and never answers.
        socket.on("data", () => answering && socket.write(EMPTY_RESULT));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "u",
      database: "d",
      max: 1,
      Client: guardedClient(100),
    } as PoolConfig);
    pool.on("error", () => undefined);
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await pool.end();
    await new Promise((resolve) => server.close(resolve));
  });

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("fails a query the server never answers, and reconnects for the next one", async () => {
    await pool.query("");
    answering = false;
    await expect(pool.query("")).rejects.toThrow("the database stopped answering");

    answering = true;
    await pool.query("");
    expect(logins).toBe(2);
  });

  it("leaves an idle connection open", async () => {
    await pool.query("");
    await wait(300);
    await pool.query("");
    expect(logins).toBe(1);
  });

  it("still notices on a connection that sat idle past the limit first", async () => {
    await pool.query("");
    await wait(300);
    answering = false;
    await expect(pool.query("")).rejects.toThrow("the database stopped answering");
  });

  it("waits longer while a long statement is allowed", async () => {
    const client = (await pool.connect()) as unknown as InstanceType<
      ReturnType<typeof guardedClient>
    > & { release(error?: boolean): void };
    client.on("error", () => undefined);
    answering = false;
    client.setSilenceLimit(400);
    const started = Date.now();
    await expect(client.query("")).rejects.toThrow("the database stopped answering");
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    client.release(true);
  });
});
