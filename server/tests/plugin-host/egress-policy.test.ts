import { describe, expect, it } from "@jest/globals";
import {
  hostFromConfigValue,
  invalidEgressConfigKeys,
  isAllowed,
  parseAllowRule,
  resolveEgressAllow,
} from "../../plugin-host/egress-policy";
import { isBlockedAddress } from "../../utils/address-policy";

describe("egress policy", () => {
  it("refuses internal, reserved and IPv4-mapped addresses", () => {
    const blocked = [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.5",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:8.8.8.8",
      "::ffff:127.0.0.1",
      "2002:0808:0808::1",
      "::2",
      "64:ff9b:1::1",
      "fec0::1",
      "192.88.99.1",
      "not-an-ip",
    ];
    for (const address of blocked)
      expect([address, isBlockedAddress(address)]).toEqual([address, true]);
    for (const address of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"]) {
      expect([address, isBlockedAddress(address)]).toEqual([address, false]);
    }
  });

  it("rejects host names that parse as numbers", () => {
    for (const rule of ["127.1", "0x7f.1", "1.2.3.4", "example.0x1", "example.123"]) {
      expect([rule, parseAllowRule(rule)]).toEqual([rule, null]);
    }
    expect(parseAllowRule("123.example.com")).not.toBeNull();
  });

  it("parses static rules and rejects malformed ones", () => {
    expect(parseAllowRule("API.Example.com")).toEqual({
      host: "api.example.com",
      wildcard: false,
      port: 443,
    });
    expect(parseAllowRule("*.example.com:8443")).toEqual({
      host: "example.com",
      wildcard: true,
      port: 8443,
    });
    for (const bad of [
      "1.2.3.4",
      "localhost",
      "a b.com",
      "example.com:0",
      "example.com:99999",
      "*.",
      "",
    ]) {
      expect([bad, parseAllowRule(bad)]).toEqual([bad, null]);
    }
  });

  it("matches wildcards on subdomains only, and the declared port only", () => {
    const rules = ["*.fbcdn.net", "api.example.com:8443"].map((text) => parseAllowRule(text)!);
    expect(isAllowed(rules, "scontent.xx.fbcdn.net", 443)).toBe(true);
    expect(isAllowed(rules, "fbcdn.net", 443)).toBe(false);
    expect(isAllowed(rules, "evilfbcdn.net", 443)).toBe(false);
    expect(isAllowed(rules, "api.example.com", 443)).toBe(false);
    expect(isAllowed(rules, "api.example.com", 8443)).toBe(true);
  });

  it("derives hosts from config values", () => {
    expect(hostFromConfigValue("https://Chat.Example.com/app")).toEqual({
      host: "chat.example.com",
      port: 443,
    });
    expect(hostFromConfigValue("http://shop.example.com")).toEqual({
      host: "shop.example.com",
      port: 80,
    });
    expect(hostFromConfigValue("shop.example.com:8080")).toEqual({
      host: "shop.example.com",
      port: 8080,
    });
    expect(hostFromConfigValue("acme", ".zendesk.com")).toEqual({
      host: "acme.zendesk.com",
      port: 443,
    });
    expect(hostFromConfigValue("acme.zendesk.com", ".zendesk.com")).toEqual({
      host: "acme.zendesk.com",
      port: 443,
    });
    expect(hostFromConfigValue("acme.evil.com", ".zendesk.com")).toBeNull();
    expect(hostFromConfigValue("http://127.0.0.1:3001")).toBeNull();
    expect(hostFromConfigValue("https://user:pw@shop.example.com")).toBeNull();
    expect(hostFromConfigValue("ftp://shop.example.com")).toBeNull();
    expect(hostFromConfigValue(undefined)).toBeNull();
  });

  it("resolves declared entries against the organization's config", () => {
    const allow = resolveEgressAllow(
      ["api.stripe.com", { fromConfig: "baseUrl" }, { fromConfig: "missing" }],
      { baseUrl: "https://crm.example.com" },
    );
    expect(allow).toEqual(["api.stripe.com:443", "crm.example.com:443"]);
  });

  it("names the config keys whose value is not a usable public host", () => {
    const entries = [{ fromConfig: "baseUrl" }];
    for (const baseUrl of [
      "http://169.254.169.254",
      "http://localhost:3001/x#",
      "http://redis:6379",
    ]) {
      expect(invalidEgressConfigKeys(entries, { baseUrl })).toEqual(["baseUrl"]);
    }
    expect(invalidEgressConfigKeys(entries, { baseUrl: "https://crm.example.com" })).toEqual([]);
    expect(invalidEgressConfigKeys(entries, {})).toEqual([]);
    expect(invalidEgressConfigKeys(["api.example.com"], { baseUrl: "localhost" })).toEqual([]);
    expect(
      invalidEgressConfigKeys([{ fromConfig: "shop", suffix: ".myshopify.com" }], {
        shop: "evil.example",
      }),
    ).toEqual(["shop"]);
  });

  it("accepts a value that any one of a key's entries accepts", () => {
    const entries = [
      { fromConfig: "account", suffix: ".vtexcommercestable.com.br" },
      { fromConfig: "account", suffix: ".myvtex.com" },
    ];
    expect(invalidEgressConfigKeys(entries, { account: "acme.myvtex.com" })).toEqual([]);
    expect(invalidEgressConfigKeys(entries, { account: "acme.example.com" })).toEqual(["account"]);
  });
});
