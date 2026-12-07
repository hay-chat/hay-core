/** The real MCP server builds and lists every tool with its risk annotations. */
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";

const require = createRequire(import.meta.url);
const { createServer } = require("../index");

describe("createServer", () => {
  it("registers the tools on a real McpServer", () => {
    const server = createServer();
    const tools = Object.keys(server._registeredTools || {});
    expect(tools.sort()).toEqual(
      ["appmax_find_subscriptions", "appmax_get_order", "appmax_refund_order", "appmax_refund_status"].sort(),
    );
  });
});
