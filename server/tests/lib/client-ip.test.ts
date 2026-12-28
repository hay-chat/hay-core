import { describe, it, expect } from "@jest/globals";
import { getClientIp, rateLimitIp } from "@server/lib/client-ip";

describe("getClientIp", () => {
  it("takes the address our proxy appended, not client-supplied entries", () => {
    // The reverse proxy appends the peer it saw to whatever X-Forwarded-For the client sent.
    expect(getClientIp({ "x-forwarded-for": "198.51.100.1, 203.0.113.7" }, "10.0.0.1", 1)).toBe(
      "203.0.113.7",
    );
    expect(getClientIp({ "x-forwarded-for": "203.0.113.7" }, "10.0.0.1", 1)).toBe("203.0.113.7");
  });

  it("walks back one entry per trusted hop", () => {
    expect(
      getClientIp({ "x-forwarded-for": "198.51.100.1, 203.0.113.7, 10.0.0.3" }, "10.0.0.1", 2),
    ).toBe("203.0.113.7");
  });

  it("ignores forwarding headers when no proxy is trusted", () => {
    expect(getClientIp({ "x-forwarded-for": "203.0.113.7" }, "10.0.0.1", 0)).toBe("10.0.0.1");
    expect(getClientIp({ "x-real-ip": "203.0.113.8" }, "10.0.0.1", 1)).toBe("10.0.0.1");
  });

  it("falls back to the leftmost address when the chain is shorter than the hops", () => {
    expect(getClientIp({}, "10.0.0.1", 1)).toBe("10.0.0.1");
    expect(getClientIp({}, undefined, 1)).toBe("Unknown");
  });
});

describe("rateLimitIp", () => {
  it("counts addresses of one IPv6 /64 together", () => {
    expect(rateLimitIp("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateLimitIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("keeps different /64s apart", () => {
    expect(rateLimitIp("2001:db8:1:2::1")).not.toBe(rateLimitIp("2001:db8:1:3::1"));
  });

  it("leaves IPv4 and unknown values alone and unwraps mapped IPv4", () => {
    expect(rateLimitIp("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitIp("::FFFF:cb00:7107")).toBe("203.0.113.7");
    expect(rateLimitIp("Unknown")).toBe("Unknown");
  });
});
