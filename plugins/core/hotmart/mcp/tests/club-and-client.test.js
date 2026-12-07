import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sale, TOKEN_ROUTE, historyRoute, page } = require("./fixtures");
const { createFakeServer, mockFetch, ANONYMOUS } = require("./harness");
const { registerClubTools, configuredCourses } = require("../tools/club");
const { registerPurchaseTools } = require("../tools/purchases");
const { resetToken, hmApi, basicToken } = require("../lib/client");

let server;
beforeEach(() => {
  resetToken();
  process.env.HOTMART_CLUB_SUBDOMAINS = "excel-do-zero, https://clube-word.club.hotmart.com/";
  process.env.HOTMART_SANDBOX = "false";
  server = createFakeServer();
  registerClubTools(server);
  registerPurchaseTools(server);
});

const student = (over = {}) => ({
  user_id: "n2OM623n46",
  engagement: "LOW",
  name: "Ana Souza",
  email: "ana@example.com",
  last_access_date: 1700000000,
  first_access_date: 1690000000,
  role: "STUDENT",
  progress: { completed_percentage: 45, total: 11, completed: 5 },
  status: "ACTIVE",
  access_count: 3,
  class_id: "qV7y1Jm7Jn",
  type: "BUYER",
  ...over,
});

describe("hotmart_get_course_access", () => {
  it("reads the configured subdomains, accepting pasted URLs", () => {
    expect(configuredCourses()).toEqual(["excel-do-zero", "clube-word"]);
  });

  it("finds the student in one course and lists the next lessons", async () => {
    const { calls } = mockFetch([
      TOKEN_ROUTE,
      {
        path: "/club/api/v1/users",
        reply: ({ query }) =>
          query.get("subdomain") === "excel-do-zero"
            ? page([student(), student({ user_id: "other", email: "ana@example.com.br" })])
            : page([]),
      },
      {
        path: "/club/api/v1/users/n2OM623n46/lessons",
        reply: () => ({
          lessons: [
            { page_name: "Intro", module_name: "Módulo 1", is_completed: true },
            { page_name: "Fórmulas", module_name: "Módulo 2", is_completed: false },
          ],
        }),
      },
    ]);
    const res = await server.call("hotmart_get_course_access", {});
    expect(res.data.enrollments).toHaveLength(1);
    expect(res.data.enrollments[0]).toMatchObject({
      course: "excel-do-zero",
      status: "ACTIVE",
      progress: { percent: 45, completedLessons: 5, totalLessons: 11 },
      lastAccessOn: "2023-11-14",
      nextLessons: [{ module: "Módulo 2", lesson: "Fórmulas" }],
    });
    const lessonCall = calls.find((c) => c.path.endsWith("/lessons"));
    expect(lessonCall.query.get("subdomain")).toBe("excel-do-zero");
  });

  it("explains a blocked student", async () => {
    mockFetch([TOKEN_ROUTE, { path: "/club/api/v1/users", reply: () => page([student({ status: "BLOCKED" })]) }]);
    const res = await server.call("hotmart_get_course_access", { course: "word" });
    expect(res.data.enrollments[0].statusMeaning).toContain("blocked");
  });

  it("says when the buyer is not enrolled", async () => {
    mockFetch([TOKEN_ROUTE, { path: "/club/api/v1/users", reply: () => page([]) }]);
    const res = await server.call("hotmart_get_course_access", {});
    expect(res.data.found).toBe(false);
    expect(res.data.coursesChecked).toEqual(["excel-do-zero", "clube-word"]);
  });

  it("needs configured courses", async () => {
    process.env.HOTMART_CLUB_SUBDOMAINS = "";
    const { calls } = mockFetch([TOKEN_ROUTE]);
    const res = await server.call("hotmart_get_course_access", {});
    expect(res.error.details.reason).toBe("NO_COURSES_CONFIGURED");
    expect(calls).toHaveLength(0);
  });

  it("refuses an unverified visitor", async () => {
    mockFetch([TOKEN_ROUTE]);
    const res = await server.call("hotmart_get_course_access", {}, ANONYMOUS);
    expect(res.error.code).toBe("PRECONDITION");
  });
});

describe("client", () => {
  it("strips the Basic prefix from the token", () => {
    expect(basicToken("  Basic abc== ")).toBe("abc==");
    expect(basicToken("abc==")).toBe("abc==");
  });

  it("uses the sandbox host when configured", async () => {
    process.env.HOTMART_SANDBOX = "true";
    const { calls } = mockFetch([TOKEN_ROUTE, { path: "/user/api/v1/me", reply: () => ({ id: 1 }) }]);
    await hmApi("GET", "/user/api/v1/me");
    expect(calls[1].url.host).toBe("sandbox.hotmart.com");
  });

  it("caches the token and fetches a new one after a 401", async () => {
    let tokens = 0;
    let first = true;
    const { calls } = mockFetch([
      { method: "POST", path: "/security/oauth/token", reply: () => ({ access_token: `tok-${++tokens}`, expires_in: 172799 }) },
      {
        path: "/user/api/v1/me",
        reply: () => {
          if (first) {
            first = false;
            return { status: 401, body: { error: "invalid_token", error_description: "expired" } };
          }
          return { id: 1 };
        },
      },
    ]);
    await hmApi("GET", "/user/api/v1/me");
    await hmApi("GET", "/user/api/v1/me");
    expect(tokens).toBe(2);
    const api = calls.filter((c) => c.path === "/user/api/v1/me").map((c) => c.init.headers.Authorization);
    expect(api).toEqual(["Bearer tok-1", "Bearer tok-2", "Bearer tok-2"]);
  });

  it("reports rejected credentials as AUTH_FAILED", async () => {
    mockFetch([
      { method: "POST", path: "/security/oauth/token", reply: () => ({ status: 401, body: { error: "unauthorized" } }) },
      historyRoute([sale()]),
    ]);
    const res = await server.call("hotmart_get_purchase", { transaction: "HP12455690122399" });
    expect(res.error.code).toBe("AUTH_FAILED");
    expect(res.error.message).toContain("reconnected");
  });

  it("retries a 429 and then succeeds", async () => {
    let n = 0;
    mockFetch([
      TOKEN_ROUTE,
      {
        path: "/user/api/v1/me",
        reply: () =>
          ++n === 1
            ? { status: 429, body: { error: "too_many_requests" }, headers: { "Retry-After": "0.001" } }
            : { id: 1 },
      },
    ]);
    expect(await hmApi("GET", "/user/api/v1/me")).toEqual({ id: 1 });
    expect(n).toBe(2);
  });

  it("gives up on a persistent 429 with RATE_LIMITED", async () => {
    mockFetch([
      TOKEN_ROUTE,
      { path: "/user/api/v1/me", reply: () => ({ status: 429, body: { error: "too_many_requests" }, headers: { "Retry-After": "0.001" } }) },
    ]);
    await expect(hmApi("GET", "/user/api/v1/me")).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("relays Hotmart's error description", async () => {
    mockFetch([
      TOKEN_ROUTE,
      { path: "/user/api/v1/me", reply: () => ({ status: 400, body: { error: "invalid_parameter", error_description: "Bad date" } }) },
    ]);
    await expect(hmApi("GET", "/user/api/v1/me")).rejects.toMatchObject({
      code: "BAD_INPUT",
      message: "Hotmart refused: Bad date (invalid_parameter)",
    });
  });
});
