import type { Socket } from "net";
import { Client } from "pg";

/** What `pg` keeps on a client but does not type. */
type ClientInternals = { connection: { stream: Socket }; readyForQuery: boolean };

/** A pg client that gives up on a server that stops answering; see guardedClient(). */
export interface SilenceLimited {
  /** Change how long a running query may go without any network activity. */
  setSilenceLimit(ms: number): void;
  resetSilenceLimit(): void;
}

/**
 * A `pg` client class that drops its connection when a running query sees no network
 * activity for `limitMs`.
 *
 * When the database host is replaced (failover, resize, maintenance) an open connection can
 * go dead without being closed. A query on it then waits until TCP gives up, about 15
 * minutes, and whatever awaits it hangs: on 2026-12-07 that stopped every scheduled job.
 * Postgres's own statement_timeout cannot help, since that server is gone. Dropping the
 * connection fails the query and makes the pool open a new one.
 *
 * `limitMs` must be longer than the statement timeout, so a live server always answers first.
 * Idle connections are left to TCP keepalive.
 */
export function guardedClient(limitMs: number) {
  return class GuardedClient extends Client implements SilenceLimited {
    constructor(config?: ConstructorParameters<typeof Client>[0]) {
      super(config);
      const client = this as unknown as ClientInternals;
      this.once("connect", () => {
        const { stream } = client.connection;
        stream.on("timeout", () => {
          if (client.readyForQuery) return; // no query is running
          stream.destroy(new Error("Connection terminated: the database stopped answering"));
        });
        stream.setTimeout(limitMs);
      });
    }

    setSilenceLimit(ms: number): void {
      (this as unknown as ClientInternals).connection.stream.setTimeout(ms);
    }

    resetSilenceLimit(): void {
      this.setSilenceLimit(limitMs);
    }
  };
}
