import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["mcp/tests/**/*.test.js", "test/**/*.test.ts"],
    environment: "node",
  },
});
