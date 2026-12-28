/**
 * Hay Plugin SDK - Register API Implementation
 *
 * Implementation of the registration API for declaring plugin capabilities.
 *
 * @module @hay/plugin-sdk/sdk/register
 */

import type {
  HayRegisterAPI,
  RegisterAuthAPI,
  UIRegistrationAPI,
  ConfigFieldDescriptor,
  ApiKeyAuthOptions,
  OAuth2AuthOptions,
  HttpMethod,
  RouteHandler,
  RouteOptions,
  PluginPage,
  CronJobOptions,
  WebhookDedupeDescriptor,
  WebhookRoutingDescriptor,
  RegisterWebchatAPI,
  WebchatContributionOptions,
  WebchatGateEvent,
  WebchatGateHandler,
  WebchatGateOptions,
  SetupOptions,
  SetupStepKind,
} from "../types/index.js";
import { PluginRegistry } from "./registry.js";
import type { HayLogger } from "../types/index.js";

/** Default gate timeout (ms) when the plugin does not declare one. */
export const WEBCHAT_GATE_DEFAULT_TIMEOUT_MS = 3000;
/** Maximum gate timeout (ms): a gate blocks a shopper's first message. */
export const WEBCHAT_GATE_MAX_TIMEOUT_MS = 5000;

const WEBCHAT_CONTRIBUTION_TYPES = ["challenge@1", "cart@1"] as const;
const WEBCHAT_GATE_EVENTS: WebchatGateEvent[] = ["conversation.create", "message.send"];

/**
 * Plugin manifest structure (minimal).
 *
 * Used for validating env var allowlist.
 *
 * @internal
 */
export interface PluginManifest {
  /**
   * Array of allowed environment variable names.
   * If undefined, no env vars are allowed.
   */
  env?: string[];
}

/**
 * Register API options.
 *
 * @internal
 */
export interface RegisterAPIOptions {
  /**
   * Plugin registry for storing registrations.
   */
  registry: PluginRegistry;

  /**
   * Plugin manifest (for env var validation).
   */
  manifest?: PluginManifest;

  /**
   * Logger for validation warnings/errors.
   */
  logger: HayLogger;
}

/**
 * Create a Register API instance.
 *
 * @param options - Register API options
 * @returns Register API implementation
 *
 * @internal
 */
export function createRegisterAPI(options: RegisterAPIOptions): HayRegisterAPI {
  const { registry, manifest, logger } = options;

  // Create auth sub-API
  const auth: RegisterAuthAPI = {
    apiKey(authOptions: ApiKeyAuthOptions): void {
      // Validate auth options
      validateApiKeyAuthOptions(authOptions, registry);

      // Register the auth method
      registry.registerAuthMethod(authOptions);

      logger.debug("Registered API key auth method", { id: authOptions.id });
    },

    oauth2(authOptions: OAuth2AuthOptions): void {
      // Validate auth options
      validateOAuth2AuthOptions(authOptions, registry, manifest);

      // Register the auth method
      registry.registerAuthMethod(authOptions);

      logger.debug("Registered OAuth2 auth method", { id: authOptions.id });
    },
  };

  // Create UI registration API
  const uiRegistrationAPI: UIRegistrationAPI = {
    page(page: PluginPage): void {
      // Validate page
      validatePluginPage(page);

      // Register the UI page
      registry.registerUIPage(page);

      logger.debug("Registered UI page", { id: page.id, slot: page.slot });
    },
  };

  const webchat: RegisterWebchatAPI = {
    contribution(contribution: WebchatContributionOptions): void {
      validateWebchatContribution(contribution, registry);
      registry.registerWebchatContribution(contribution);
      logger.debug("Registered webchat contribution", {
        id: contribution.id,
        type: contribution.type,
      });
    },

    gate(event: WebchatGateEvent, handler: WebchatGateHandler, gateOptions?: WebchatGateOptions) {
      const { timeoutMs, failurePolicy } = validateWebchatGate(event, handler, gateOptions);
      registry.registerWebchatGate({ event, handler, timeoutMs, failurePolicy });
      logger.debug("Registered webchat gate", { event, timeoutMs, failurePolicy });
    },
  };

  // Create main register API
  const registerAPI: HayRegisterAPI = {
    route(
      method: HttpMethod,
      path: string,
      optionsOrHandler: RouteOptions | RouteHandler,
      maybeHandler?: RouteHandler,
    ): void {
      const [options, handler] =
        typeof optionsOrHandler === "function"
          ? [{}, optionsOrHandler]
          : [optionsOrHandler, maybeHandler as RouteHandler];

      // Validate inputs
      validateHttpMethod(method);
      validateRoutePath(path);
      validateRouteHandler(handler);

      // Register the route
      registry.registerRoute({ method, path, handler, public: options.public === true });

      logger.debug("Registered route", { method, path });
    },

    config(schema: Record<string, ConfigFieldDescriptor>): void {
      // Validate schema
      validateConfigSchema(schema, manifest, logger);

      // Register the config
      registry.registerConfig(schema);

      const fieldCount = Object.keys(schema).length;
      logger.debug("Registered config schema", { fields: fieldCount });
    },

    ui: uiRegistrationAPI,

    auth,

    cron(cronOptions: CronJobOptions): void {
      validateCronOptions(cronOptions);

      registry.registerCronJob(cronOptions);

      logger.debug("Registered cron job", {
        name: cronOptions.name,
        schedule: cronOptions.schedule,
      });
    },

    webhookRouting(descriptor: WebhookRoutingDescriptor): void {
      validateWebhookRouting(descriptor);

      registry.registerWebhookRouting(descriptor);

      logger.debug("Registered webhook routing strategy", {
        signatureHeader: descriptor.signature.header,
        itemsPath: descriptor.routeKeyPath.itemsPath,
      });
    },

    webchat,

    setup(setupOptions: SetupOptions): void {
      validateSetup(setupOptions);
      registry.registerSetup(setupOptions);
      logger.debug("Registered setup", {
        steps: setupOptions.steps.length,
        hasStatus: typeof setupOptions.status === "function",
      });
    },
  };

  return registerAPI;
}

/**
 * Validate cron job options.
 *
 * @param options - Cron options to validate
 * @throws {Error} If options are invalid
 *
 * @internal
 */
function validateCronOptions(options: CronJobOptions): void {
  if (!options || typeof options !== "object") {
    throw new Error("Cron options must be an object");
  }

  if (!options.name || typeof options.name !== "string") {
    throw new Error("Cron job name must be a non-empty string");
  }

  if (!/^[a-z0-9_-]+$/i.test(options.name)) {
    throw new Error(
      `Cron job name "${options.name}" must contain only letters, numbers, hyphens and underscores`,
    );
  }

  if (!options.schedule || typeof options.schedule !== "string") {
    throw new Error("Cron job schedule must be a non-empty cron expression string");
  }

  // 5-field cron expression (minute hour day-of-month month day-of-week).
  const fieldCount = options.schedule.trim().split(/\s+/).length;
  if (fieldCount !== 5) {
    throw new Error(`Cron job schedule "${options.schedule}" must be a 5-field cron expression`);
  }

  if (typeof options.handler !== "function") {
    throw new Error("Cron job handler must be a function");
  }

  if (options.retryPolicy !== undefined) {
    const { maxRetries, backoff } = options.retryPolicy;
    if (maxRetries !== undefined && (typeof maxRetries !== "number" || maxRetries < 0)) {
      throw new Error("Cron job retryPolicy.maxRetries must be a non-negative number");
    }
    if (backoff !== undefined && backoff !== "fixed" && backoff !== "exponential") {
      throw new Error('Cron job retryPolicy.backoff must be "fixed" or "exponential"');
    }
  }
}

/**
 * Validate a webchat contribution.
 *
 * Only shape is checked here; Core validates the resolved props against the
 * schema it owns for each contribution type.
 *
 * @internal
 */
function validateWebchatContribution(
  contribution: WebchatContributionOptions,
  registry: PluginRegistry,
): void {
  if (!contribution || typeof contribution !== "object") {
    throw new Error("Webchat contribution must be an object");
  }
  if (!contribution.id || !/^[a-z0-9_-]+$/i.test(contribution.id)) {
    throw new Error(
      "Webchat contribution id must contain only letters, numbers, hyphens and underscores",
    );
  }
  if (!(WEBCHAT_CONTRIBUTION_TYPES as readonly string[]).includes(contribution.type)) {
    throw new Error(
      `Webchat contribution type "${contribution.type}" is not supported. Use one of: ${WEBCHAT_CONTRIBUTION_TYPES.join(", ")}`,
    );
  }
  if (!contribution.props || typeof contribution.props !== "object") {
    throw new Error("Webchat contribution props must be an object");
  }
  for (const [key, value] of Object.entries(contribution.props)) {
    if (typeof value === "object" && value !== null) {
      if (typeof value.name !== "string" || !registry.hasConfigField(value.name)) {
        throw new Error(
          `Webchat contribution prop "${key}" references unknown config field "${value?.name}". Register config before contributions.`,
        );
      }
      if (registry.getConfigField(value.name)?.encrypted) {
        throw new Error(
          `Webchat contribution prop "${key}" references encrypted config field "${value.name}"; contribution props are public`,
        );
      }
    } else if (!["string", "number", "boolean"].includes(typeof value)) {
      throw new Error(
        `Webchat contribution prop "${key}" must be a string, number, boolean or config field reference`,
      );
    }
  }
}

/**
 * Validate a webchat gate and apply defaults.
 *
 * @internal
 */
function validateWebchatGate(
  event: WebchatGateEvent,
  handler: WebchatGateHandler,
  options: WebchatGateOptions | undefined,
): { timeoutMs: number; failurePolicy: "open" | "closed" } {
  if (!WEBCHAT_GATE_EVENTS.includes(event)) {
    throw new Error(
      `Webchat gate event "${event}" is not supported. Use one of: ${WEBCHAT_GATE_EVENTS.join(", ")}`,
    );
  }
  if (typeof handler !== "function") {
    throw new Error("Webchat gate handler must be a function");
  }
  const timeoutMs = options?.timeoutMs ?? WEBCHAT_GATE_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || timeoutMs <= 0 || timeoutMs > WEBCHAT_GATE_MAX_TIMEOUT_MS) {
    throw new Error(
      `Webchat gate timeoutMs must be between 1 and ${WEBCHAT_GATE_MAX_TIMEOUT_MS} ms`,
    );
  }
  const failurePolicy = options?.failurePolicy ?? "open";
  if (failurePolicy !== "open" && failurePolicy !== "closed") {
    throw new Error('Webchat gate failurePolicy must be "open" or "closed"');
  }
  return { timeoutMs, failurePolicy };
}

const SETUP_STEP_KINDS: SetupStepKind[] = ["fields", "connect", "component", "external", "verify"];
const SETUP_STEP_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Validate a setup declaration. Field names are not checked against the config
 * schema here (config may be registered after setup); core skips unknown ones.
 *
 * @internal
 */
function validateSetup(options: SetupOptions): void {
  if (!options || !Array.isArray(options.steps) || options.steps.length === 0) {
    throw new Error("Setup must declare at least one step");
  }
  const ids = new Set<string>();
  for (const step of options.steps) {
    if (!step || typeof step.id !== "string" || !SETUP_STEP_ID.test(step.id)) {
      throw new Error(
        `Setup step id "${step?.id}" must start with a letter and use letters, digits, - or _`,
      );
    }
    if (ids.has(step.id)) {
      throw new Error(`Setup step id "${step.id}" is declared twice`);
    }
    ids.add(step.id);
    if (!SETUP_STEP_KINDS.includes(step.kind)) {
      throw new Error(
        `Setup step "${step.id}" has unknown kind "${step.kind}". Use one of: ${SETUP_STEP_KINDS.join(", ")}`,
      );
    }
    if (step.optional !== undefined && typeof step.optional !== "boolean") {
      throw new Error(`Setup step "${step.id}": optional must be a boolean`);
    }
    if (
      step.fields !== undefined &&
      (!Array.isArray(step.fields) || step.fields.some((field) => typeof field !== "string"))
    ) {
      throw new Error(`Setup step "${step.id}": fields must be an array of config field names`);
    }
    if (step.kind === "component" && (typeof step.component !== "string" || !step.component)) {
      throw new Error(`Setup step "${step.id}" (component) must name its component`);
    }
    if (
      step.kind === "external" &&
      (typeof step.url !== "string" || !/^https:\/\//.test(step.url))
    ) {
      throw new Error(`Setup step "${step.id}" (external) needs an https url`);
    }
  }
  if (options.status !== undefined && typeof options.status !== "function") {
    throw new Error("Setup status must be a function");
  }
}

/**
 * Validate a webhook routing descriptor.
 *
 * @param descriptor - Webhook routing descriptor to validate
 * @throws {Error} If the descriptor is invalid
 *
 * @internal
 */
/** Longest dedupe window a plugin may declare (7 days). */
const MAX_DEDUPE_WINDOW_SECONDS = 7 * 24 * 60 * 60;

function validateWebhookDedupe(dedupe: WebhookDedupeDescriptor): void {
  if (typeof dedupe !== "object" || dedupe === null) {
    throw new Error("Webhook routing dedupe must be an object");
  }
  if (dedupe.source === "header") {
    if (!dedupe.header || typeof dedupe.header !== "string") {
      throw new Error("Webhook routing dedupe.header must be a non-empty string");
    }
  } else if (dedupe.source === "body-path") {
    if (!dedupe.path || typeof dedupe.path !== "string") {
      throw new Error("Webhook routing dedupe.path must be a non-empty string");
    }
  } else if (dedupe.source !== "raw-body") {
    throw new Error('Webhook routing dedupe.source must be "header", "body-path" or "raw-body"');
  }
  const { windowSeconds } = dedupe;
  if (
    windowSeconds !== undefined &&
    (!Number.isInteger(windowSeconds) ||
      windowSeconds < 1 ||
      windowSeconds > MAX_DEDUPE_WINDOW_SECONDS)
  ) {
    throw new Error(
      `Webhook routing dedupe.windowSeconds must be an integer from 1 to ${MAX_DEDUPE_WINDOW_SECONDS}`,
    );
  }
}

function validateWebhookRouting(descriptor: WebhookRoutingDescriptor): void {
  if (!descriptor || typeof descriptor !== "object") {
    throw new Error("Webhook routing descriptor must be an object");
  }

  const { signature, verificationChallenge, routeKeyPath, dedupe, ack } = descriptor;

  if (ack !== undefined && ack !== "immediate" && ack !== "after-forward") {
    throw new Error('Webhook routing ack must be "immediate" or "after-forward"');
  }

  if (!signature || typeof signature !== "object") {
    throw new Error("Webhook routing signature must be an object");
  }
  if (!signature.header || typeof signature.header !== "string") {
    throw new Error("Webhook routing signature.header must be a non-empty string");
  }
  if (
    !["sha256-hmac", "sha256-hmac-base64", "svix", "sha256-hmac-timestamped"].includes(
      signature.format,
    )
  ) {
    throw new Error(
      'Webhook routing signature.format must be "sha256-hmac", "sha256-hmac-base64", "svix" or "sha256-hmac-timestamped"',
    );
  }
  if (signature.signatureKey !== undefined) {
    if (signature.format !== "sha256-hmac-timestamped") {
      throw new Error(
        'Webhook routing signature.signatureKey is only valid for the "sha256-hmac-timestamped" format',
      );
    }
    if (
      typeof signature.signatureKey !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(signature.signatureKey) ||
      signature.signatureKey === "t"
    ) {
      throw new Error(
        'Webhook routing signature.signatureKey must be letters, digits, "-" or "_" and not "t"',
      );
    }
  }
  if (signature.format === "svix" && signature.header.toLowerCase() !== "svix-signature") {
    throw new Error(
      'Webhook routing signature.header must be "svix-signature" for the svix format',
    );
  }
  if (!signature.secretEnv || typeof signature.secretEnv !== "string") {
    throw new Error("Webhook routing signature.secretEnv must be a non-empty string");
  }

  if (!routeKeyPath || typeof routeKeyPath !== "object") {
    throw new Error("Webhook routing routeKeyPath must be an object");
  }
  if (!routeKeyPath.itemsPath || typeof routeKeyPath.itemsPath !== "string") {
    throw new Error("Webhook routing routeKeyPath.itemsPath must be a non-empty string");
  }
  if (!routeKeyPath.keyPath || typeof routeKeyPath.keyPath !== "string") {
    throw new Error("Webhook routing routeKeyPath.keyPath must be a non-empty string");
  }
  if (routeKeyPath.keyTransform !== undefined && routeKeyPath.keyTransform !== "email-address") {
    throw new Error('Webhook routing routeKeyPath.keyTransform must be "email-address"');
  }
  if (routeKeyPath.nested !== undefined) {
    const { nested } = routeKeyPath;
    if (typeof nested !== "object" || nested === null) {
      throw new Error("Webhook routing routeKeyPath.nested must be an object");
    }
    if (!nested.itemsPath || typeof nested.itemsPath !== "string") {
      throw new Error("Webhook routing routeKeyPath.nested.itemsPath must be a non-empty string");
    }
    if (!nested.keyPath || typeof nested.keyPath !== "string") {
      throw new Error("Webhook routing routeKeyPath.nested.keyPath must be a non-empty string");
    }
  }

  if (dedupe !== undefined) {
    validateWebhookDedupe(dedupe);
  }

  if (verificationChallenge !== undefined) {
    if (typeof verificationChallenge !== "object" || verificationChallenge === null) {
      throw new Error("Webhook routing verificationChallenge must be an object");
    }
    const { modeParam, verifyTokenParam, challengeParam, verifyTokenConfigField, verifyTokenEnv } =
      verificationChallenge;
    if (!modeParam || typeof modeParam !== "string") {
      throw new Error("Webhook routing verificationChallenge.modeParam must be a non-empty string");
    }
    if (!verifyTokenParam || typeof verifyTokenParam !== "string") {
      throw new Error(
        "Webhook routing verificationChallenge.verifyTokenParam must be a non-empty string",
      );
    }
    if (!challengeParam || typeof challengeParam !== "string") {
      throw new Error(
        "Webhook routing verificationChallenge.challengeParam must be a non-empty string",
      );
    }
    if (verifyTokenConfigField !== undefined && typeof verifyTokenConfigField !== "string") {
      throw new Error(
        "Webhook routing verificationChallenge.verifyTokenConfigField must be a string",
      );
    }
    if (verifyTokenEnv !== undefined && typeof verifyTokenEnv !== "string") {
      throw new Error("Webhook routing verificationChallenge.verifyTokenEnv must be a string");
    }
    if (!verifyTokenConfigField && !verifyTokenEnv) {
      throw new Error(
        "Webhook routing verificationChallenge requires verifyTokenConfigField or verifyTokenEnv",
      );
    }
  }

  const { deauthorization } = descriptor;
  if (deauthorization !== undefined) {
    if (typeof deauthorization !== "object" || deauthorization === null) {
      throw new Error("Webhook routing deauthorization must be an object");
    }
    if (deauthorization.format !== "signed-request") {
      throw new Error('Webhook routing deauthorization.format must be "signed-request"');
    }
    for (const field of ["param", "secretEnv", "keyPath"] as const) {
      if (!deauthorization[field] || typeof deauthorization[field] !== "string") {
        throw new Error(`Webhook routing deauthorization.${field} must be a non-empty string`);
      }
    }
  }
}

// ============================================================================
// Validation Functions
// ============================================================================

/**
 * Validate HTTP method.
 *
 * @param method - HTTP method to validate
 * @throws {Error} If method is invalid
 *
 * @internal
 */
function validateHttpMethod(method: HttpMethod): void {
  const validMethods: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

  if (!validMethods.includes(method)) {
    throw new Error(`Invalid HTTP method: ${method}. Must be one of: ${validMethods.join(", ")}`);
  }
}

/**
 * Validate route path.
 *
 * @param path - Route path to validate
 * @throws {Error} If path is invalid
 *
 * @internal
 */
function validateRoutePath(path: string): void {
  if (!path || typeof path !== "string") {
    throw new Error("Route path must be a non-empty string");
  }

  if (!path.startsWith("/")) {
    throw new Error(`Route path must start with "/": ${path}`);
  }
}

/**
 * Validate route handler.
 *
 * @param handler - Route handler to validate
 * @throws {Error} If handler is invalid
 *
 * @internal
 */
function validateRouteHandler(handler: RouteHandler): void {
  if (typeof handler !== "function") {
    throw new Error("Route handler must be a function");
  }
}

/**
 * Validate config schema.
 *
 * @param schema - Config schema to validate
 * @param manifest - Plugin manifest (for env validation)
 * @param logger - Logger for warnings
 * @throws {Error} If schema is invalid
 *
 * @internal
 */
function validateConfigSchema(
  schema: Record<string, ConfigFieldDescriptor>,
  manifest: PluginManifest | undefined,
  _logger: HayLogger,
): void {
  if (!schema || typeof schema !== "object") {
    throw new Error("Config schema must be an object");
  }

  const allowedEnvVars = manifest?.env || [];

  for (const [fieldName, descriptor] of Object.entries(schema)) {
    // Validate field name
    if (!fieldName || typeof fieldName !== "string") {
      throw new Error("Config field name must be a non-empty string");
    }

    // Validate descriptor
    if (!descriptor || typeof descriptor !== "object") {
      throw new Error(`Config field "${fieldName}" descriptor must be an object`);
    }

    // Validate type
    const validTypes = ["string", "number", "boolean", "json"];
    if (!validTypes.includes(descriptor.type)) {
      throw new Error(
        `Config field "${fieldName}" has invalid type: ${descriptor.type}. Must be one of: ${validTypes.join(", ")}`,
      );
    }

    // Validate env var (if specified)
    if (descriptor.env) {
      if (typeof descriptor.env !== "string") {
        throw new Error(`Config field "${fieldName}" env must be a string`);
      }

      // Check if env var is in manifest allowlist
      if (!allowedEnvVars.includes(descriptor.env)) {
        throw new Error(
          `Config field "${fieldName}" references env var "${descriptor.env}" which is not in manifest allowlist. ` +
            `Add "${descriptor.env}" to the "env" array in package.json hay-plugin configuration.`,
        );
      }
    }

    if (descriptor.advanced !== undefined && typeof descriptor.advanced !== "boolean") {
      throw new Error(`Config field "${fieldName}" advanced must be a boolean`);
    }

    // Validate default value type (if provided)
    if (descriptor.default !== undefined) {
      validateDefaultValue(fieldName, descriptor);
    }
  }
}

/**
 * Validate default value matches field type.
 *
 * @param fieldName - Field name (for error messages)
 * @param descriptor - Field descriptor
 *
 * @internal
 */
function validateDefaultValue(fieldName: string, descriptor: ConfigFieldDescriptor): void {
  const { type, default: defaultValue } = descriptor;

  let valid = false;

  switch (type) {
    case "string":
      valid = typeof defaultValue === "string";
      break;
    case "number":
      valid = typeof defaultValue === "number" && !isNaN(defaultValue);
      break;
    case "boolean":
      valid = typeof defaultValue === "boolean";
      break;
    case "json":
      // JSON can be any type (object, array, etc.)
      valid = true;
      break;
  }

  if (!valid) {
    throw new Error(
      `Config field "${fieldName}" default value has wrong type. Expected ${type}, got ${typeof defaultValue}`,
    );
  }
}

/**
 * Validate API key auth options.
 *
 * @param options - Auth options to validate
 * @param registry - Plugin registry (to check config fields)
 * @param manifest - Plugin manifest (to check env vars named by tokenRequestEnvHeaders)
 * @throws {Error} If options are invalid
 *
 * @internal
 */
function validateApiKeyAuthOptions(options: ApiKeyAuthOptions, registry: PluginRegistry): void {
  if (!options || typeof options !== "object") {
    throw new Error("API key auth options must be an object");
  }

  // Validate id
  if (!options.id || typeof options.id !== "string") {
    throw new Error("API key auth id must be a non-empty string");
  }

  // Validate label
  if (!options.label || typeof options.label !== "string") {
    throw new Error("API key auth label must be a non-empty string");
  }

  // Validate configField
  if (!options.configField || typeof options.configField !== "string") {
    throw new Error("API key auth configField must be a non-empty string");
  }

  // Verify config field exists
  if (!registry.hasConfigField(options.configField)) {
    throw new Error(
      `API key auth references config field "${options.configField}" which hasn't been registered. ` +
        `Register config schema before registering auth methods.`,
    );
  }
}

/** Parameters the platform sets itself, which a renamed parameter must not collide with. */
const RESERVED_OAUTH_PARAMS = {
  // Authorize URL query.
  clientIdParam: new Set([
    "redirect_uri",
    "response_type",
    "state",
    "scope",
    "optional_scope",
    "code_challenge",
    "code_challenge_method",
  ]),
  // Code-exchange body.
  codeParam: new Set(["grant_type", "redirect_uri", "client_id", "client_secret", "code_verifier"]),
};

/** Token-request headers the platform sets itself. */
const RESERVED_TOKEN_REQUEST_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-length",
  "accept",
  "host",
  "cookie",
]);

/** A header name; "_" is allowed because some providers use it (`X_CLIENT_ID`). */
const TOKEN_HEADER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Longest text a plugin may put before an env-sourced header value. */
const MAX_ENV_HEADER_PREFIX_LENGTH = 32;

/** Callback query parameters the platform reads itself. */
const RESERVED_CALLBACK_PARAMS = new Set(["code", "state", "error"]);

/**
 * Validate OAuth2 auth options.
 *
 * @param options - Auth options to validate
 * @param registry - Plugin registry (to check config fields)
 * @throws {Error} If options are invalid
 *
 * @internal
 */
function validateOAuth2AuthOptions(
  options: OAuth2AuthOptions,
  registry: PluginRegistry,
  manifest: PluginManifest | undefined,
): void {
  if (!options || typeof options !== "object") {
    throw new Error("OAuth2 auth options must be an object");
  }

  // Validate id
  if (!options.id || typeof options.id !== "string") {
    throw new Error("OAuth2 auth id must be a non-empty string");
  }

  // Validate label
  if (!options.label || typeof options.label !== "string") {
    throw new Error("OAuth2 auth label must be a non-empty string");
  }

  // Validate authorizationUrl
  if (!options.authorizationUrl || typeof options.authorizationUrl !== "string") {
    throw new Error("OAuth2 auth authorizationUrl must be a non-empty string");
  }

  // Validate tokenUrl
  if (!options.tokenUrl || typeof options.tokenUrl !== "string") {
    throw new Error("OAuth2 auth tokenUrl must be a non-empty string");
  }

  // Validate clientId field reference
  if (!options.clientId || typeof options.clientId !== "object") {
    throw new Error("OAuth2 auth clientId must be a ConfigFieldReference object");
  }

  if (!options.clientId.name || typeof options.clientId.name !== "string") {
    throw new Error("OAuth2 auth clientId.name must be a non-empty string");
  }

  if (!registry.hasConfigField(options.clientId.name)) {
    throw new Error(
      `OAuth2 auth clientId references config field "${options.clientId.name}" which hasn't been registered. ` +
        `Register config schema before registering auth methods.`,
    );
  }

  // Validate clientSecret field reference
  if (!options.clientSecret || typeof options.clientSecret !== "object") {
    throw new Error("OAuth2 auth clientSecret must be a ConfigFieldReference object");
  }

  if (!options.clientSecret.name || typeof options.clientSecret.name !== "string") {
    throw new Error("OAuth2 auth clientSecret.name must be a non-empty string");
  }

  if (!registry.hasConfigField(options.clientSecret.name)) {
    throw new Error(
      `OAuth2 auth clientSecret references config field "${options.clientSecret.name}" which hasn't been registered. ` +
        `Register config schema before registering auth methods.`,
    );
  }

  const assertion = options.clientAssertion;
  if (assertion !== undefined) {
    if (!assertion.privateKeyEnv || typeof assertion.privateKeyEnv !== "string") {
      throw new Error("OAuth2 auth clientAssertion.privateKeyEnv must be a non-empty string");
    }
    const check = assertion.existingTokenCheck;
    if (check !== undefined && (!check.url || !check.header)) {
      throw new Error("OAuth2 auth clientAssertion.existingTokenCheck needs a url and a header");
    }
  }

  // Validate scopes (if provided)
  if (options.scopes !== undefined) {
    if (!Array.isArray(options.scopes)) {
      throw new Error("OAuth2 auth scopes must be an array");
    }

    for (const scope of options.scopes) {
      if (typeof scope !== "string") {
        throw new Error("OAuth2 auth scopes must be an array of strings");
      }
    }
  }

  // Validate authorizationParams (if provided)
  if (options.authorizationParams !== undefined) {
    if (
      typeof options.authorizationParams !== "object" ||
      options.authorizationParams === null ||
      Array.isArray(options.authorizationParams)
    ) {
      throw new Error("OAuth2 auth authorizationParams must be a plain object");
    }

    for (const value of Object.values(options.authorizationParams)) {
      if (typeof value !== "string") {
        throw new Error("OAuth2 auth authorizationParams values must all be strings");
      }
    }
  }

  // Validate connectFlow (if provided)
  if (
    options.connectFlow !== undefined &&
    options.connectFlow !== "redirect" &&
    options.connectFlow !== "client"
  ) {
    throw new Error('OAuth2 auth connectFlow must be "redirect" or "client"');
  }

  if (
    options.tokenRequestFormat !== undefined &&
    options.tokenRequestFormat !== "form" &&
    options.tokenRequestFormat !== "json"
  ) {
    throw new Error('OAuth2 auth tokenRequestFormat must be "form" or "json"');
  }

  // A grant type is a short name or an absolute URI: never empty, never spaced.
  if (
    options.codeGrantType !== undefined &&
    (typeof options.codeGrantType !== "string" || !/^\S+$/.test(options.codeGrantType))
  ) {
    throw new Error("OAuth2 auth codeGrantType must be a non-empty string without spaces");
  }

  // Validate the non-standard flow options (if provided)
  for (const key of ["clientIdParam", "codeParam"] as const) {
    const value = options[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
      throw new Error(`OAuth2 auth ${key} must be a parameter name (letters, digits, "_")`);
    }
    if (RESERVED_OAUTH_PARAMS[key].has(value)) {
      throw new Error(`OAuth2 auth ${key} cannot be "${value}": the platform sets that parameter`);
    }
  }

  if (
    options.redirectUriTrailingSlash !== undefined &&
    typeof options.redirectUriTrailingSlash !== "boolean"
  ) {
    throw new Error("OAuth2 auth redirectUriTrailingSlash must be a boolean");
  }

  if (
    options.refreshTokenUrl !== undefined &&
    (typeof options.refreshTokenUrl !== "string" || !options.refreshTokenUrl)
  ) {
    throw new Error("OAuth2 auth refreshTokenUrl must be a non-empty string");
  }

  // Header names the token request already uses, lower-cased, to refuse duplicates.
  const tokenHeaderNames = new Set<string>();
  const claimTokenHeader = (option: string, name: string): void => {
    const lower = name.toLowerCase();
    if (tokenHeaderNames.has(lower)) {
      throw new Error(`OAuth2 auth ${option} sets the header "${name}" twice`);
    }
    tokenHeaderNames.add(lower);
  };

  const endpointAuth = options.tokenEndpointAuth;
  if (endpointAuth !== undefined && endpointAuth !== "body" && endpointAuth !== "basic") {
    if (
      typeof endpointAuth !== "object" ||
      endpointAuth === null ||
      endpointAuth.type !== "headers"
    ) {
      throw new Error(
        'OAuth2 auth tokenEndpointAuth must be "body", "basic" or { type: "headers", idHeader, secretHeader }',
      );
    }
    for (const key of ["idHeader", "secretHeader"] as const) {
      const name = endpointAuth[key];
      if (typeof name !== "string" || !TOKEN_HEADER_NAME_PATTERN.test(name)) {
        throw new Error(`OAuth2 auth tokenEndpointAuth.${key} must be a header name`);
      }
      if (RESERVED_TOKEN_REQUEST_HEADERS.has(name.toLowerCase())) {
        throw new Error(
          `OAuth2 auth tokenEndpointAuth.${key} cannot be "${name}": the platform sets that header`,
        );
      }
      claimTokenHeader("tokenEndpointAuth", name);
    }
  }

  if (options.tokenRequestEnvHeaders !== undefined) {
    const envHeaders = options.tokenRequestEnvHeaders;
    if (typeof envHeaders !== "object" || envHeaders === null || Array.isArray(envHeaders)) {
      throw new Error("OAuth2 auth tokenRequestEnvHeaders must be a plain object");
    }
    const allowedEnvVars = manifest?.env || [];
    for (const [name, source] of Object.entries(envHeaders)) {
      if (!TOKEN_HEADER_NAME_PATTERN.test(name)) {
        throw new Error("OAuth2 auth tokenRequestEnvHeaders keys must be header names");
      }
      const lower = name.toLowerCase();
      if (
        lower === "authorization"
          ? endpointAuth === "basic"
          : RESERVED_TOKEN_REQUEST_HEADERS.has(lower)
      ) {
        throw new Error(
          `OAuth2 auth tokenRequestEnvHeaders cannot set "${name}": the platform sets that header`,
        );
      }
      if (typeof source !== "object" || source === null) {
        throw new Error(`OAuth2 auth tokenRequestEnvHeaders["${name}"] must be { env, prefix? }`);
      }
      if (typeof source.env !== "string" || !source.env) {
        throw new Error(
          `OAuth2 auth tokenRequestEnvHeaders["${name}"].env must be a non-empty string`,
        );
      }
      if (!allowedEnvVars.includes(source.env)) {
        throw new Error(
          `OAuth2 auth tokenRequestEnvHeaders["${name}"] references env var "${source.env}" which is not in manifest allowlist. ` +
            `Add "${source.env}" to the "env" array in package.json hay-plugin configuration.`,
        );
      }
      if (
        source.prefix !== undefined &&
        (typeof source.prefix !== "string" ||
          source.prefix.length > MAX_ENV_HEADER_PREFIX_LENGTH ||
          /[\r\n]/.test(source.prefix))
      ) {
        throw new Error(
          `OAuth2 auth tokenRequestEnvHeaders["${name}"].prefix must be a short single-line string`,
        );
      }
      claimTokenHeader("tokenRequestEnvHeaders", name);
    }
  }

  if (
    options.tokenHostFromCallbackParam !== undefined &&
    (typeof options.tokenHostFromCallbackParam !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(options.tokenHostFromCallbackParam) ||
      RESERVED_CALLBACK_PARAMS.has(options.tokenHostFromCallbackParam))
  ) {
    throw new Error(
      "OAuth2 auth tokenHostFromCallbackParam must be a callback query parameter name other than code, state and error",
    );
  }

  if (options.tokenRequestHeaders !== undefined) {
    const headers = options.tokenRequestHeaders;
    if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
      throw new Error("OAuth2 auth tokenRequestHeaders must be a plain object");
    }
    for (const [name, value] of Object.entries(headers)) {
      if (!/^[a-zA-Z0-9-]+$/.test(name) || typeof value !== "string" || /[\r\n]/.test(value)) {
        throw new Error("OAuth2 auth tokenRequestHeaders must map header names to strings");
      }
      if (RESERVED_TOKEN_REQUEST_HEADERS.has(name.toLowerCase())) {
        throw new Error(
          `OAuth2 auth tokenRequestHeaders cannot set "${name}": the platform sets that header`,
        );
      }
      claimTokenHeader("tokenRequestHeaders", name);
    }
  }

  if (options.tokenResponse !== undefined) {
    const envelope = options.tokenResponse;
    if (typeof envelope !== "object" || envelope === null) {
      throw new Error("OAuth2 auth tokenResponse must be an object");
    }
    if (typeof envelope.dataPath !== "string" || !envelope.dataPath) {
      throw new Error("OAuth2 auth tokenResponse.dataPath must be a non-empty string");
    }
    if (
      envelope.errorCodePath !== undefined &&
      (typeof envelope.errorCodePath !== "string" || !envelope.errorCodePath)
    ) {
      throw new Error("OAuth2 auth tokenResponse.errorCodePath must be a non-empty string");
    }
  }

  // Validate scopeSeparator (if provided)
  if (options.scopeSeparator !== undefined && typeof options.scopeSeparator !== "string") {
    throw new Error("OAuth2 auth scopeSeparator must be a string");
  }

  // Validate tokenExchange / tokenRefresh declarative token ops (if provided)
  for (const [key, op] of [
    ["tokenExchange", options.tokenExchange],
    ["tokenRefresh", options.tokenRefresh],
  ] as const) {
    if (op === undefined) continue;
    if (typeof op !== "object" || op === null) {
      throw new Error(`OAuth2 auth ${key} must be an object`);
    }
    if (typeof op.url !== "string" || !op.url) {
      throw new Error(`OAuth2 auth ${key}.url must be a non-empty string`);
    }
    if (typeof op.grantType !== "string" || !op.grantType) {
      throw new Error(`OAuth2 auth ${key}.grantType must be a non-empty string`);
    }
    if (typeof op.tokenParam !== "string" || !op.tokenParam) {
      throw new Error(`OAuth2 auth ${key}.tokenParam must be a non-empty string`);
    }
  }
}

/**
 * Validate plugin page.
 *
 * @param page - Plugin page to validate
 * @throws {Error} If page is invalid
 *
 * @internal
 */
function validatePluginPage(page: PluginPage): void {
  if (!page || typeof page !== "object") {
    throw new Error("Plugin page must be an object");
  }

  // Validate id
  if (!page.id || typeof page.id !== "string") {
    throw new Error("Plugin page id must be a non-empty string");
  }

  // Validate title
  if (!page.title || typeof page.title !== "string") {
    throw new Error("Plugin page title must be a non-empty string");
  }

  // Validate component
  if (!page.component || typeof page.component !== "string") {
    throw new Error("Plugin page component must be a non-empty string");
  }

  // Validate slot (if provided)
  if (page.slot !== undefined) {
    const validSlots = ["standalone", "after-settings", "before-settings"];
    if (!validSlots.includes(page.slot)) {
      throw new Error(
        `Plugin page slot must be one of: ${validSlots.join(", ")}. Got: ${page.slot}`,
      );
    }
  }

  // Validate icon (if provided)
  if (page.icon !== undefined && typeof page.icon !== "string") {
    throw new Error("Plugin page icon must be a string");
  }

  // Validate requiresSetup (if provided)
  if (page.requiresSetup !== undefined && typeof page.requiresSetup !== "boolean") {
    throw new Error("Plugin page requiresSetup must be a boolean");
  }
}
