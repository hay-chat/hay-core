/**
 * Entry point of the `browser-egress` container: `node dist/browser-egress/main.js`.
 *
 * Listens on a unix socket shared with the browser container, which has no
 * network of its own. Set BROWSER_EGRESS_LISTEN to a port number to listen on
 * TCP instead, for a browser that reaches the proxy over a private network.
 */
import { chmodSync, mkdirSync, rmSync } from "fs";
import path from "path";
import { BrowserEgressProxy } from "./proxy";

const target = process.env.BROWSER_EGRESS_LISTEN?.trim() || "/run/hay-browser-egress/proxy.sock";

function write(level: "info" | "warn" | "error", msg: string, fields: object = {}): void {
  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    service: "browser-egress",
    msg,
    ...fields,
  });
  (level === "info" ? process.stdout : process.stderr).write(`${line}\n`);
}

const server = new BrowserEgressProxy({
  onDecision: ({ allowed, ...fields }) => {
    if (!allowed) write("warn", "browser egress deny", fields);
  },
}).createServer();

server.once("error", (error) => {
  write("error", "Browser egress proxy failed to start", { err: String(error) });
  process.exit(1);
});

if (/^\d+$/.test(target)) {
  server.listen(Number(target), () => write("info", "Browser egress proxy listening", { target }));
} else {
  mkdirSync(path.dirname(target), { recursive: true });
  rmSync(target, { force: true });
  server.listen(target, () => {
    // The browser container runs as the same user.
    chmodSync(target, 0o660);
    write("info", "Browser egress proxy listening", { target });
  });
}

const stop = (): void => process.exit(0);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
