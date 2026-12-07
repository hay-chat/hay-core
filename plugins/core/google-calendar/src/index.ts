/**
 * Google Calendar Plugin
 *
 * Lets the agent book appointments straight into the business's Google
 * Calendar: find free times (working hours minus free/busy), book with the
 * customer as a guest (Google emails the invitation, optionally with a Meet
 * link), and look up, move or cancel the appointments it booked. Tool names
 * match the Cal.com plugin so scheduling playbooks work with either.
 *
 * Runs the bundled MCP server in ./mcp against the Calendar REST API v3.
 * Connecting is Google OAuth 2.0 with Hay.chat's Google app (GOOGLE_OAUTH_CLIENT_*
 * on the server); core runs the flow and refreshes the 1-hour access tokens.
 *
 * Why not Google's hosted Calendar MCP server (calendarmcp.googleapis.com): its
 * tools are generic event CRUD, so the business's rules and the customer's
 * privacy could not be enforced in code, and its Standard tier allows 5,000
 * requests a day per Cloud project, shared by every Hay.chat customer. See README.
 *
 * @see https://developers.google.com/workspace/calendar/api/v3/reference
 */

import { defineHayPlugin } from "@hay/plugin-sdk";
import {
  AUTHORIZATION_PARAMS,
  AUTHORIZATION_URL,
  OAUTH_SCOPES,
  TOKEN_URL,
  accessTokenOf,
  calendarList,
  checkCalendars,
} from "./connection.js";

/** Config field → env var of the MCP server (see mcp/lib/settings.js). */
const SETTINGS_ENV: Record<string, string> = {
  calendars: "GOOGLE_CALENDAR_CALENDARS",
  conflictCalendars: "GOOGLE_CALENDAR_CONFLICT_CALENDARS",
  workingHours: "GOOGLE_CALENDAR_WORKING_HOURS",
  slotMinutes: "GOOGLE_CALENDAR_SLOT_MINUTES",
  bufferMinutes: "GOOGLE_CALENDAR_BUFFER_MINUTES",
  minNoticeHours: "GOOGLE_CALENDAR_MIN_NOTICE_HOURS",
  maxDaysAhead: "GOOGLE_CALENDAR_MAX_DAYS_AHEAD",
  timeZone: "GOOGLE_CALENDAR_TIME_ZONE",
  addMeetLink: "GOOGLE_CALENDAR_ADD_MEET",
  eventTitle: "GOOGLE_CALENDAR_EVENT_TITLE",
};

export default defineHayPlugin((globalCtx) => ({
  name: "Google Calendar",

  onInitialize(ctx) {
    ctx.register.config({
      clientId: {
        type: "string",
        label: "OAuth client ID",
        description: "Set by the Hay.chat server (GOOGLE_OAUTH_CLIENT_ID). Leave empty.",
        required: false,
        serverOnly: true,
        env: "GOOGLE_OAUTH_CLIENT_ID",
      },
      clientSecret: {
        type: "string",
        label: "OAuth client secret",
        description: "Set by the Hay.chat server (GOOGLE_OAUTH_CLIENT_SECRET). Leave empty.",
        required: false,
        encrypted: true,
        serverOnly: true,
        env: "GOOGLE_OAUTH_CLIENT_SECRET",
      },
      calendars: {
        type: "string",
        label: "Calendars",
        description:
          "Calendar ID(s) the agent may book into, separated by commas. Leave empty for your " +
          "main calendar. Find an ID in Google Calendar → Settings → the calendar → Integrate " +
          "calendar. Several calendars (one per person or room) let the customer choose.",
        required: false,
        default: "primary",
      },
      timeZone: {
        type: "string",
        label: "Time zone",
        description:
          "Time zone of your working hours, e.g. America/Sao_Paulo or Europe/Lisbon. Leave empty " +
          "to use each calendar's own time zone.",
        required: false,
      },
      workingHours: {
        type: "string",
        label: "Working hours",
        description:
          'When customers can book, e.g. "Mon-Fri 09:00-12:00, 13:00-18:00; Sat 09:00-13:00". ' +
          "Day names in English or Portuguese work.",
        required: false,
        default: "Mon-Fri 09:00-17:00",
      },
      slotMinutes: {
        type: "number",
        label: "Appointment length (minutes)",
        description: "How long each appointment is. Times are offered on this grid.",
        required: false,
        default: 30,
      },
      bufferMinutes: {
        type: "number",
        label: "Buffer (minutes)",
        description: "Free time kept before and after every other event in your calendar.",
        required: false,
        default: 0,
      },
      minNoticeHours: {
        type: "number",
        label: "Minimum notice (hours)",
        description: "How far ahead an appointment must be booked.",
        required: false,
        default: 2,
      },
      maxDaysAhead: {
        type: "number",
        label: "Book up to (days ahead)",
        description: "How far into the future customers can book.",
        required: false,
        default: 30,
      },
      eventTitle: {
        type: "string",
        label: "Appointment name",
        description:
          'Name of the appointment, used as the event title ("Consultation with Ana Silva"). ' +
          "The customer sees it in the invitation.",
        required: false,
        default: "Appointment",
      },
      addMeetLink: {
        type: "boolean",
        label: "Add a Google Meet link",
        description: "Turn on for online appointments: every booking gets its own Meet link.",
        required: false,
        default: false,
      },
      conflictCalendars: {
        type: "string",
        label: "Also check these calendars",
        description:
          "Other calendar IDs (comma-separated) whose busy times also block bookings, e.g. your " +
          "personal calendar. Only busy times are read, never event details.",
        required: false,
        advanced: true,
      },
    });

    // Hay.chat's Google app: core resolves id/secret from the GOOGLE_OAUTH_CLIENT_*
    // server env, runs the consent flow and refreshes the tokens.
    ctx.register.auth.oauth2({
      id: "google-calendar-oauth",
      label: "Connect with Google",
      authorizationUrl: AUTHORIZATION_URL,
      tokenUrl: TOKEN_URL,
      scopes: OAUTH_SCOPES,
      authorizationParams: AUTHORIZATION_PARAMS,
      clientId: ctx.config.field("clientId"),
      clientSecret: ctx.config.field("clientSecret"),
    });

    ctx.register.setup({
      steps: [
        { id: "connect", kind: "connect" },
        { id: "calendar", kind: "fields", fields: ["calendars", "timeZone"] },
        {
          id: "availability",
          kind: "fields",
          fields: [
            "workingHours",
            "slotMinutes",
            "bufferMinutes",
            "minNoticeHours",
            "maxDaysAhead",
          ],
        },
        {
          id: "appointment",
          kind: "fields",
          fields: ["eventTitle", "addMeetLink"],
          optional: true,
        },
        { id: "verify", kind: "verify" },
      ],
    });

    globalCtx.logger.info("Google Calendar plugin config, auth and setup registered");
  },

  /** Connection test: every configured calendar is in the account and owned by it. */
  async onValidateAuth(ctx) {
    const token = accessTokenOf(ctx.auth);
    // Before the OAuth flow finishes there is no token yet; nothing to check.
    if (!token) return true;
    try {
      await checkCalendars(token, calendarList(ctx.config.getOptional("calendars")));
      return true;
    } catch (error) {
      ctx.logger.warn("Google Calendar connection check failed");
      throw error;
    }
  },

  async onStart(ctx) {
    if (!accessTokenOf(ctx.auth)) {
      ctx.logger.info(
        "Google Calendar: not connected yet. Click Connect with Google. MCP not started.",
      );
      return;
    }

    await ctx.mcp.startLocalStdio({
      id: "google-calendar-mcp",
      command: "node",
      args: ["index.js"],
      cwd: "./mcp",
      // Read before every call: the 1-hour access token changes while the worker runs.
      env: () => {
        const token = accessTokenOf(ctx.auth);
        if (!token) {
          throw new Error("Google Calendar is not connected. Connect it again in the plugin settings.");
        }
        const env: Record<string, string> = { GOOGLE_CALENDAR_ACCESS_TOKEN: token };
        for (const [field, name] of Object.entries(SETTINGS_ENV)) {
          const value = ctx.config.getOptional<unknown>(field);
          if (value !== undefined && value !== null && value !== "") env[name] = String(value);
        }
        return env;
      },
    });
    ctx.logger.info("Google Calendar MCP server started", { orgId: ctx.org.id });
  },

  // The platform restarts the MCP server on config changes; no state is held here.
  async onConfigUpdate(ctx) {
    ctx.logger.info("Google Calendar plugin config updated");
  },

  // The platform stops the MCP server (and its child process); nothing else was opened.
  async onDisable(ctx) {
    ctx.logger.info("Google Calendar plugin disabled", { orgId: ctx.org.id });
  },
}));
