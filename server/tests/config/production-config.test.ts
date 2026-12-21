import { describe, it, expect, afterEach, jest } from "@jest/globals";

/**
 * validateProductionConfig: a production server refuses to start with
 * missing or default secrets and reports weaker settings as warnings.
 */

const VALID_ENV = {
  NODE_ENV: "production",
  JWT_SECRET: "a".repeat(32),
  JWT_REFRESH_SECRET: "b".repeat(32),
  API_DOMAIN: "api.example.com",
  DASHBOARD_DOMAIN: "app.example.com",
  OPENAI_API_KEY: "sk-test",
  DB_PASSWORD: "a-strong-db-password",
  RABBITMQ_URL: "amqp://hay:a-strong-mq-password@mq:5672/",
  PLUGIN_ENCRYPTION_KEY: "c".repeat(32),
  LOG_LEVEL: "info",
  DB_HOST: "localhost",
  REDIS_HOST: "localhost",
  TRUST_PROXY: "1",
  CLAMAV_HOST: "clamav",
};

const originalEnv = { ...process.env };

function load(overrides: Record<string, string | undefined>) {
  jest.resetModules();
  process.env = { ...VALID_ENV } as NodeJS.ProcessEnv;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("../../config/env") as typeof import("../../config/env");
}

describe("validateProductionConfig", () => {
  afterEach(() => {
    process.env = originalEnv;
  });

  it("accepts a complete production configuration without warnings", () => {
    expect(load({}).validateProductionConfig()).toEqual([]);
  });

  it.each([
    ["DB_PASSWORD unset", { DB_PASSWORD: undefined }, "DB_PASSWORD"],
    ["the default DB password", { DB_PASSWORD: "hay_password" }, "DB_PASSWORD"],
    ["RABBITMQ_URL unset", { RABBITMQ_URL: undefined }, "RABBITMQ_URL"],
    [
      "default RabbitMQ credentials",
      { RABBITMQ_URL: "amqp://hay:hay_password@mq:5672/" },
      "RABBITMQ_URL",
    ],
    ["PLUGIN_ENCRYPTION_KEY unset", { PLUGIN_ENCRYPTION_KEY: undefined }, "PLUGIN_ENCRYPTION_KEY"],
    ["a short PLUGIN_ENCRYPTION_KEY", { PLUGIN_ENCRYPTION_KEY: "short" }, "PLUGIN_ENCRYPTION_KEY"],
    ["a short INTERNAL_API_SECRET", { INTERNAL_API_SECRET: "short" }, "INTERNAL_API_SECRET"],
  ])("refuses to start with %s", (_label, overrides, variable) => {
    expect(() => load(overrides).validateProductionConfig()).toThrow(variable);
  });

  it("warns when conversation documents are not scanned", () => {
    const warnings = load({ CLAMAV_HOST: undefined }).validateProductionConfig();
    expect(warnings.join("\n")).toMatch(/CLAMAV_HOST/);
  });

  it("warns when the proxy hop count is left to its default", () => {
    expect(load({ TRUST_PROXY: undefined }).validateProductionConfig().join("\n")).toMatch(
      /TRUST_PROXY/,
    );
  });

  it("warns about debug logging and unverified TLS on a private network", () => {
    const warnings = load({
      LOG_LEVEL: "debug",
      DB_HOST: "postgres",
      DB_SSL: "true",
      REDIS_HOST: "redis",
    }).validateProductionConfig();
    expect(warnings.join("\n")).toMatch(/LOG_LEVEL=debug/);
    expect(warnings.join("\n")).toMatch(/DB_SSL_CA/);
  });

  it("warns about settings that loosen the defaults", () => {
    const warnings = load({
      SSO_ALLOW_PRIVATE_PROVIDER_HOSTS: "true",
      ALLOW_CUSTOM_PLUGIN_UI: "true",
      CHROME_DISABLE_SANDBOX: "true",
      JEV_ENABLED: "true",
    })
      .validateProductionConfig()
      .join("\n");
    for (const name of [
      "SSO_ALLOW_PRIVATE_PROVIDER_HOSTS",
      "ALLOW_CUSTOM_PLUGIN_UI",
      "CHROME_DISABLE_SANDBOX",
      "JEV_ENABLED",
    ]) {
      expect(warnings).toContain(name);
    }
  });

  it("does not warn about the browser sandbox when the browser is its own service", () => {
    const warnings = load({
      CHROME_DISABLE_SANDBOX: "true",
      CHROME_REMOTE_URL: "http://browser:9222",
    }).validateProductionConfig();
    expect(warnings.join("\n")).not.toContain("CHROME_DISABLE_SANDBOX");
  });

  it("refuses a Jev address that is not https", () => {
    expect(() =>
      load({ JEV_ENABLED: "true", JEV_BASE_URL: "http://jev.internal" }).validateProductionConfig(),
    ).toThrow("JEV_BASE_URL");
  });

  it.each([
    ["no TLS to a remote database", { DB_HOST: "db.example.com" }, "DB_SSL"],
    ["no CA for a remote database", { DB_HOST: "db.example.com", DB_SSL: "true" }, "DB_SSL_CA"],
    ["no password for a remote Redis", { REDIS_HOST: "redis.example.com" }, "REDIS_PASSWORD"],
  ])("refuses to start with %s", (_label, overrides, variable) => {
    expect(() => load(overrides).validateProductionConfig()).toThrow(variable);
  });

  it("refuses an internal API secret with no signature requirement or address allowlist", () => {
    const secret = { INTERNAL_API_SECRET: "i".repeat(32) };
    expect(() => load(secret).validateProductionConfig()).toThrow("INTERNAL_API_REQUIRE_SIGNATURE");
    expect(
      load({ ...secret, INTERNAL_API_REQUIRE_SIGNATURE: "true" }).validateProductionConfig(),
    ).toEqual([]);
    expect(
      load({ ...secret, INTERNAL_API_ALLOWED_IPS: "203.0.113.5" }).validateProductionConfig(),
    ).toEqual([]);
  });

  it("refuses custom plugins without isolation unless explicitly allowed", () => {
    const custom = { ALLOW_CUSTOM_PLUGINS: "true" };
    expect(load({ ...custom, PLUGIN_ISOLATION: "strict" }).validateProductionConfig()).toEqual([]);
    expect(() => load(custom).validateProductionConfig()).toThrow("PLUGIN_ISOLATION");
    expect(
      load({ ...custom, ALLOW_UNISOLATED_CUSTOM_PLUGINS: "true" }).validateProductionConfig(),
    ).toEqual([expect.stringContaining("ALLOW_UNISOLATED_CUSTOM_PLUGINS")]);
  });

  it("accepts a remote database with TLS and a CA", () => {
    expect(
      load({
        DB_HOST: "db.example.com",
        DB_SSL: "true",
        DB_SSL_CA: "-----BEGIN CERTIFICATE-----",
      }).validateProductionConfig(),
    ).toEqual([]);
  });

  it("refuses to start when NODE_ENV is unset", () => {
    expect(() => load({ NODE_ENV: undefined }).validateProductionConfig()).toThrow("NODE_ENV");
  });

  it("treats loopback, private and container hosts as not remote", () => {
    const { isRemoteHost } = load({});
    expect(
      ["localhost", "10.0.0.5", "172.20.0.2", "192.168.1.9", "postgres"].some(isRemoteHost),
    ).toBe(false);
    expect(isRemoteHost("db-do-user.b.db.ondigitalocean.com")).toBe(true);
  });

  it("skips the production checks in development", () => {
    expect(
      load({ NODE_ENV: "development", DB_PASSWORD: undefined }).validateProductionConfig(),
    ).toEqual([]);
  });

  it("defaults the log level to info", () => {
    expect(load({ LOG_LEVEL: undefined }).config.logging.level).toBe("info");
  });
});
