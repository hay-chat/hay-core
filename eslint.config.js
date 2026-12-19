const js = require("@eslint/js");
const tsPlugin = require("@typescript-eslint/eslint-plugin");
const tsParser = require("@typescript-eslint/parser");
const vuePlugin = require("eslint-plugin-vue");
const vueParser = require("vue-eslint-parser");
const prettierPlugin = require("eslint-plugin-prettier");
const prettierConfig = require("eslint-config-prettier/flat");
const globals = require("globals");

const unusedVarsRule = [
  "error",
  {
    argsIgnorePattern: "^_",
    varsIgnorePattern: "^_",
    caughtErrorsIgnorePattern: "^_",
    caughtErrors: "none", // typescript-eslint 8 defaults to "all"
  },
];

// Vue/Nuxt auto-imports used in .vue files without an explicit import.
const vueAutoImportGlobals = {
  // Vue Composition API
  ref: "readonly",
  reactive: "readonly",
  computed: "readonly",
  watch: "readonly",
  watchEffect: "readonly",
  watchPostEffect: "readonly",
  watchSyncEffect: "readonly",
  nextTick: "readonly",
  onMounted: "readonly",
  onUpdated: "readonly",
  onUnmounted: "readonly",
  onBeforeMount: "readonly",
  onBeforeUpdate: "readonly",
  onBeforeUnmount: "readonly",
  onActivated: "readonly",
  onDeactivated: "readonly",
  onErrorCaptured: "readonly",
  onRenderTracked: "readonly",
  onRenderTriggered: "readonly",
  onServerPrefetch: "readonly",
  // Vue Macros
  defineProps: "readonly",
  defineEmits: "readonly",
  defineExpose: "readonly",
  defineModel: "readonly",
  defineSlots: "readonly",
  defineOptions: "readonly",
  withDefaults: "readonly",
  // Vue Reactivity
  toRef: "readonly",
  toRefs: "readonly",
  toRaw: "readonly",
  toValue: "readonly",
  readonly: "readonly",
  shallowRef: "readonly",
  shallowReactive: "readonly",
  shallowReadonly: "readonly",
  markRaw: "readonly",
  customRef: "readonly",
  triggerRef: "readonly",
  isRef: "readonly",
  isReactive: "readonly",
  isReadonly: "readonly",
  isProxy: "readonly",
  isShallow: "readonly",
  unref: "readonly",
  proxyRefs: "readonly",
  // Vue Utilities
  provide: "readonly",
  inject: "readonly",
  h: "readonly",
  resolveComponent: "readonly",
  resolveDirective: "readonly",
  withDirectives: "readonly",
  // Nuxt 3 auto-imports
  useRoute: "readonly",
  useRouter: "readonly",
  useAsyncData: "readonly",
  useFetch: "readonly",
  useHead: "readonly",
  useLazyAsyncData: "readonly",
  useLazyFetch: "readonly",
  useNuxtApp: "readonly",
  useNuxtData: "readonly",
  useRuntimeConfig: "readonly",
  useState: "readonly",
  useExternalLink: "readonly",
  SETTINGS_NAV: "readonly",
  isSettingsTabActive: "readonly",
  visibleSettingsTabs: "readonly",
  useCookie: "readonly",
  useRequestEvent: "readonly",
  useRequestHeaders: "readonly",
  useRequestURL: "readonly",
  useRequestFetch: "readonly",
  navigateTo: "readonly",
  abortNavigation: "readonly",
  defineNuxtComponent: "readonly",
  defineNuxtPlugin: "readonly",
  defineNuxtRouteMiddleware: "readonly",
  definePageMeta: "readonly",
  refreshNuxtData: "readonly",
  clearNuxtData: "readonly",
  clearNuxtState: "readonly",
  createError: "readonly",
  showError: "readonly",
  clearError: "readonly",
  isNuxtError: "readonly",
  useError: "readonly",
  useSeoMeta: "readonly",
  defineNuxtLink: "readonly",
  // i18n auto-imports
  useI18n: "readonly",
  useLocale: "readonly",
  useLocalePath: "readonly",
  useLocaleRoute: "readonly",
  useLocaleHead: "readonly",
  useSwitchLocalePath: "readonly",
  defineI18nConfig: "readonly",
  defineI18nRoute: "readonly",
  // Global utilities
  $fetch: "readonly",
  // Project composables (auto-imported by Nuxt from dashboard/composables)
  useOrgDateTime: "readonly",
  useToast: "readonly",
  useUrlToken: "readonly",
  useDomain: "readonly",
  usePagination: "readonly",
  useCachedQuery: "readonly",
  useNewRows: "readonly",
  // Node.js types
  NodeJS: "readonly",
};

module.exports = [
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.nuxt/**",
      "**/.output/**",
      "**/coverage/**",
      "**/*.min.js",
      "**/*.d.ts",
      "**/public/**",
      "**/static/**",
      "**/vendor/**",
      // Matches the ESLint 8 ignore pattern "plugins", which skipped every plugins/ dir.
      // TODO: lint dashboard/server plugins/ folders once their existing errors are fixed.
      "**/plugins/**",
    ],
  },
  js.configs.recommended,
  ...tsPlugin.configs["flat/recommended"],
  ...vuePlugin.configs["flat/recommended"].map((config) => ({
    ...config,
    files: ["dashboard/**/*.vue"],
  })),
  prettierConfig,
  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parser: tsParser,
      sourceType: "module",
    },
    linterOptions: {
      // Keep ESLint 8 behaviour: unused eslint-disable comments are not reported.
      reportUnusedDisableDirectives: "off",
    },
    plugins: { prettier: prettierPlugin },
    rules: {
      // Prettier integration
      "prettier/prettier": "error",

      // TypeScript rules
      "@typescript-eslint/no-unused-vars": unusedVarsRule,
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/explicit-module-boundary-types": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "@typescript-eslint/no-empty-interface": "off",
      "@typescript-eslint/no-empty-function": "off",

      // General rules
      "no-console": process.env.NODE_ENV === "production" ? "warn" : "off",
      "no-debugger": process.env.NODE_ENV === "production" ? "error" : "off",
      "prefer-const": "warn",
      // Intentional infinite loops (paginated fetch, polling with internal break) are allowed.
      "no-constant-condition": ["warn", { checkLoops: false }],
      "no-empty": ["warn", { allowEmptyCatch: true }],
      // TODO: enable once tsconfig "lib" includes ES2022 so `new Error(msg, { cause })` typechecks.
      "preserve-caught-error": "off",
    },
  },
  // Vue files configuration
  {
    files: ["dashboard/**/*.vue"],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tsParser,
        sourceType: "module",
        extraFileExtensions: [".vue"],
      },
      globals: vueAutoImportGlobals,
    },
    rules: {
      // Disable ALL Vue formatting rules - let Prettier handle formatting
      "vue/max-attributes-per-line": "off",
      "vue/first-attribute-linebreak": "off",
      "vue/html-closing-bracket-newline": "off",
      "vue/html-indent": "off",
      "vue/html-self-closing": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/multiline-html-element-content-newline": "off",
      "vue/html-closing-bracket-spacing": "off",
      "vue/no-multi-spaces": "off",
      "vue/attribute-hyphenation": "off",
      "vue/mustache-interpolation-spacing": "off",
      "vue/no-spaces-around-equal-signs-in-attribute": "off",
      "vue/template-curly-spacing": "off",
      "vue/html-quotes": "off",
      "vue/props-name-casing": "off",

      // Keep non-formatting Vue rules
      "vue/multi-word-component-names": "off",
      "vue/no-v-html": "off",
      "vue/require-default-prop": "off",
      "vue/no-multiple-template-root": "off",
      "vue/no-setup-props-destructure": "off",
      "vue/block-order": ["error", { order: ["template", "script", "style"] }],
      "vue/block-lang": ["error", { script: { lang: "ts" } }],
      "vue/component-api-style": ["error", ["script-setup"]],
      // Allow both camelCase and kebab-case for custom events
      "vue/custom-event-name-casing": "off",
    },
  },
  // TypeScript files in dashboard
  {
    files: ["dashboard/**/*.ts", "dashboard/**/*.js"],
    languageOptions: {
      globals: {
        useI18n: "readonly",
        defineI18nConfig: "readonly",
      },
    },
  },
  // Server TypeScript files
  {
    files: ["server/**/*.ts", "server/**/*.js"],
    rules: {
      "no-console": "error", // Use createLogger() from @server/lib/logger instead
    },
  },
  // Server scripts and migrations (CLI tools, not app code)
  {
    files: ["server/scripts/**/*.ts", "server/database/migrations/**/*.ts"],
    rules: {
      "no-console": "off", // CLI tools can use console directly
    },
  },
  // Test files
  {
    files: [
      "**/*.test.ts",
      "**/*.spec.ts",
      "**/*.test.js",
      "**/*.spec.js",
      "**/*.test.example.ts",
      "**/tests/test-*.ts",
      "**/tests/setup.ts",
    ],
    languageOptions: {
      globals: globals.jest,
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "no-console": "off",
    },
  },
  // Dashboard app code: debug output goes through utils/logger (dev builds only).
  {
    files: ["dashboard/**/*.ts", "dashboard/**/*.vue"],
    ignores: ["dashboard/tests/**", "dashboard/scripts/**", "dashboard/**/*.test.ts"],
    rules: {
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
];
