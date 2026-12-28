const path = require("path");

module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>"],
  testMatch: ["**/*.test.ts", "**/__tests__/**/*.ts"],
  moduleNameMapper: {
    "^@server/(.*)$": "<rootDir>/$1",
    "^@plugins/(.*)$": "<rootDir>/../plugins/$1",
    // See tests/helpers/domutils-compat.ts.
    "^domutils$": "<rootDir>/tests/helpers/domutils-compat.ts",
    // ESM-only; see tests/helpers/puppeteer-stub.ts.
    "^(puppeteer-core|@puppeteer/browsers)$": "<rootDir>/tests/helpers/puppeteer-stub.ts",
    // pdfkit's font data loader reads import.meta.url in its Node build, which
    // cannot compile to CommonJS; the browser build carries the same data inline.
    "^#binary-trie$": path.join(
      path.dirname(require.resolve("unicode-properties")),
      "binaryTrie.browser.js",
    ),
  },
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      {
        tsconfig: {
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
          strict: false,
          // zod 4 infers object types only with strictNullChecks; noImplicitAny keeps
          // evolving `let x = null` declarations typed the way the build sees them.
          strictNullChecks: true,
          noImplicitAny: true,
          skipLibCheck: true,
        },
        diagnostics: {
          ignoreCodes: [2345, 2322], // Ignore type mismatch errors in tests
        },
      },
    ],
    // sanitize-html's parser chain ships ESM only. Node loads it through
    // require(esm) at runtime, but Jest's CommonJS runtime cannot, so compile it.
    "^.+\\.js$": [
      "ts-jest",
      { tsconfig: { allowJs: true, esModuleInterop: true }, diagnostics: false },
    ],
  },
  // parse5 8 and its cheerio adapters (root package.json overrides) are ESM only too.
  // The optional prefix also matches a copy nested under another package.
  transformIgnorePatterns: [
    "/node_modules/(?!(.*/node_modules/)?(parse5|parse5-htmlparser2-tree-adapter|parse5-parser-stream|linkedom|cssomnom|uhyphen|css-select|css-what|boolbase|nth-check|html-escaper|htmlparser2|domhandler|domutils|domutils-upstream|domelementtype|dom-serializer|entities|file-type|marked|strtok3|token-types|@tokenizer|@borewit|uint8array-extras|uuid|web-push|https-proxy-agent|agent-base|proxy-agent-negotiate|archiver|is-stream|zip-stream|compress-commons|crc32-stream|@noble|fontkit|brotli|dfa|restructure|unicode-properties|unicode-trie|linebreak|png-js)/)",
  ],
  collectCoverageFrom: [
    "services/**/*.ts",
    "routes/**/*.ts",
    "lib/**/*.ts",
    "workers/**/*.ts",
    "!**/*.test.ts",
    "!**/node_modules/**",
    "!**/dist/**",
  ],
  coverageDirectory: "coverage",
  coverageReporters: ["text", "lcov", "html"],
  verbose: true,
  setupFilesAfterEnv: ["<rootDir>/tests/setup.ts"],
  testTimeout: 60000, // 60 seconds for integration tests with longer intervals
  maxWorkers: "50%", // Use half of available CPU cores
  // Ignore these patterns
  testPathIgnorePatterns: ["/node_modules/", "/dist/"],
};
