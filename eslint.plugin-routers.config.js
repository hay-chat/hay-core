// Plugins are excluded from the main ESLint run; this one rule still applies to
// their tRPC routers, which core invokes in-process with an organization context.
const tsParser = require("@typescript-eslint/parser");

const message = "Plugin routers must use pluginRouterProcedure from @server/trpc.";

module.exports = [
  {
    files: ["plugins/*/*/src/router.ts"],
    languageOptions: { parser: tsParser, sourceType: "module" },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["@server/trpc", "@server/trpc/init"].map((name) => ({
            name,
            importNames: ["publicProcedure"],
            message,
          })),
        },
      ],
    },
  },
];
