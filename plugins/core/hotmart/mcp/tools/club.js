/**
 * Members Area (Hotmart Club) tools — "I can't get into my course", "how far
 * along am I".
 *
 *   hotmart_get_course_access  GET /club/api/v1/users?subdomain=&email=  per configured course
 *                              (+ GET /club/api/v1/users/:user_id/lessons for one course)
 *     @see https://developers.hotmart.com/docs/en/v1/club/get-users-club/
 *     @see https://developers.hotmart.com/docs/en/v1/club/get-lessons-club/
 *
 * Every Club endpoint needs the course's subdomain, which the API cannot list:
 * the producer enters them in the plugin settings (HOTMART_CLUB_SUBDOMAINS).
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail } = require("@hay/plugin-sdk/identity");
const { hmApi, itemsOf } = require("../lib/client");
const { handle, isoDay, norm } = require("../lib/format");
const { lookupEmail } = require("../lib/access");

const MAX_COURSES = 10;

const STUDENT_STATUS = {
  ACTIVE: "active: the student can open the course",
  BLOCKED: "blocked: access was removed (usually a refund, chargeback or unpaid purchase)",
  BLOCKED_BY_OWNER: "blocked by the producer or a Members Area admin",
  OVERDUE: "blocked because the subscription payment is overdue",
};

function configuredCourses() {
  return String(process.env.HOTMART_CLUB_SUBDOMAINS || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    // Accept a pasted URL: "https://my-course.club.hotmart.com/" → "my-course".
    .map((s) => s.replace(/^https?:\/\//, "").split(/[./]/)[0])
    .filter(Boolean);
}

function pickCourses(query) {
  const all = configuredCourses();
  if (!all.length) {
    throw toolError(
      "PRECONDITION",
      "No Members Area course is set up in the Hotmart plugin, so course access cannot be " +
        "checked here. Hand off to the team (they can add the course subdomains in the plugin settings).",
      { details: { reason: "NO_COURSES_CONFIGURED" } },
    );
  }
  if (!query) return all.slice(0, MAX_COURSES);
  const q = norm(query).replace(/ /g, "");
  const matches = all.filter((s) => norm(s).replace(/ /g, "").includes(q));
  return (matches.length ? matches : all).slice(0, MAX_COURSES);
}

function shapeStudent(course, u) {
  return {
    course,
    userId: u.user_id,
    name: u.name ?? null,
    status: u.status,
    statusMeaning: STUDENT_STATUS[u.status] ?? "unknown status",
    type: u.type ?? null,
    role: u.role ?? null,
    progress: u.progress
      ? {
          percent: u.progress.completed_percentage ?? null,
          completedLessons: u.progress.completed ?? null,
          totalLessons: u.progress.total ?? null,
        }
      : null,
    firstAccessOn: isoDay(u.first_access_date),
    lastAccessOn: isoDay(u.last_access_date),
    accessCount: u.access_count ?? null,
  };
}

function registerClubTools(server) {
  server.tool(
    "hotmart_get_course_access",
    "Check the customer's access to the course in the Hotmart Members Area (Club) (READ): " +
      "whether they are enrolled, active or blocked (and why), progress (lessons done of total), " +
      "first and last access. With one course, also lists the next lessons not completed yet. " +
      "Runs only for the verified customer (their own email).",
    {
      email: z
        .string()
        .optional()
        .describe(
          "Leave out: the student is the verified customer. If given, it must be their verified " +
            "email (staff in the playground may pass any).",
        ),
      course: z
        .string()
        .optional()
        .describe("Part of the course's Members Area subdomain or name. Omit to check every course."),
    },
    handle(async (args, extra) => {
      const email = lookupEmail(extra, args.email);
      const courses = pickCourses(args.course);
      const found = (
        await Promise.all(
          courses.map(async (subdomain) => {
            const res = await hmApi("GET", "/club/api/v1/users", { query: { subdomain, email } });
            // The email filter matches partial addresses: keep exact matches only.
            return itemsOf(res)
              .filter((u) => sameEmail(u.email, email))
              .map((u) => shapeStudent(subdomain, u));
          }),
        )
      ).flat();

      if (!found.length) {
        return {
          found: false,
          email,
          coursesChecked: courses,
          summary:
            `${email} is not enrolled in ${courses.length === 1 ? courses[0] : "any of the courses checked"}. ` +
            "Access is created when Hotmart approves the purchase: check it with " +
            "hotmart_find_purchases. If it is paid, they may have signed up with another email; " +
            "hand off to the team.",
        };
      }

      if (found.length === 1 && found[0].userId) {
        // Extra detail only: the access answer stands even if this read fails.
        try {
          const res = await hmApi(
            "GET",
            `/club/api/v1/users/${encodeURIComponent(found[0].userId)}/lessons`,
            { query: { subdomain: found[0].course } },
          );
          const lessons = Array.isArray(res?.lessons) ? res.lessons : itemsOf(res);
          found[0].nextLessons = lessons
            .filter((l) => !l.is_completed)
            .slice(0, 5)
            .map((l) => ({ module: l.module_name ?? null, lesson: l.page_name ?? null }));
        } catch (err) {
          console.error("[hotmart] lesson progress unavailable:", err?.code || err?.message);
        }
      }

      return {
        found: true,
        email,
        enrollments: found,
        summary: found
          .map(
            (e) =>
              `${e.course}: ${e.statusMeaning}` +
              (e.progress?.percent !== null && e.progress?.percent !== undefined
                ? `, ${e.progress.percent}% done`
                : "") +
              (e.lastAccessOn ? `, last access ${e.lastAccessOn}` : ", never accessed"),
          )
          .join("; "),
      };
    }),
  );
}

module.exports = { registerClubTools, configuredCourses };
