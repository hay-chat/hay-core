import type { HayConfigRuntimeAPI } from "@hay/plugin-sdk/types";
import type { TwilioCredentials, TwilioSender } from "./twilio-api.js";

/** The channel slug: conversations show as "sms", customers are `sms:<E.164>`. */
export const CHANNEL = "sms";

/** E.164: "+", a non-zero country digit, at most 15 digits in all. */
const E164 = /^\+[1-9]\d{6,14}$/;

const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/;
const API_KEY_SID = /^SK[0-9a-fA-F]{32}$/;
const SERVICE_SID = /^MG[0-9a-fA-F]{32}$/;

export function isE164(value: string): boolean {
  return E164.test(value);
}

/**
 * A phone number as typed ("+55 (11) 91234-5678", "0055 11 912345678") in
 * E.164, or null. A number without an international prefix is refused: the
 * country cannot be guessed.
 */
export function normalizeE164(raw: string): string | null {
  let value = raw.trim().replace(/[\s().-]/g, "");
  if (value.startsWith("00")) value = `+${value.slice(2)}`;
  return isE164(value) ? value : null;
}

export function isAccountSid(value: string): boolean {
  return ACCOUNT_SID.test(value);
}

export function isApiKeySid(value: string): boolean {
  return API_KEY_SID.test(value);
}

/** "+15551234567" → a number sender; "MG…" → a Messaging Service; anything else → null. */
export function parseSender(raw: string | undefined): TwilioSender | null {
  const value = raw?.trim() ?? "";
  if (SERVICE_SID.test(value)) return { kind: "service", serviceSid: value };
  const phoneNumber = normalizeE164(value);
  return phoneNumber ? { kind: "number", phoneNumber } : null;
}

export function describeSender(sender: TwilioSender): string {
  return sender.kind === "number" ? sender.phoneNumber : `Messaging Service ${sender.serviceSid}`;
}

/** Everything the channel needs, read and checked from config. */
export interface TwilioSettings {
  accountSid: string;
  /** Signs every webhook (HMAC-SHA1), so it is always required. */
  authToken: string;
  /** REST credentials: the API key when one is set, else the account SID + auth token. */
  rest: TwilioCredentials;
  sender: TwilioSender;
}

export type SettingsProblem =
  | "missing_account_sid"
  | "invalid_account_sid"
  | "missing_auth_token"
  | "missing_sender"
  | "invalid_sender"
  | "incomplete_api_key"
  | "invalid_api_key_sid";

/** User-facing text for each problem (shown when credentials are checked). */
export const SETTINGS_PROBLEM_MESSAGES: Record<SettingsProblem, string> = {
  missing_account_sid: "Paste your Twilio Account SID (it starts with AC; Twilio Console → Account Info).",
  invalid_account_sid:
    "That does not look like an Account SID: it is AC followed by 32 letters and digits. Copy it again from the Twilio Console.",
  missing_auth_token:
    "Paste your Twilio Auth Token (Twilio Console → Account Info). Hay.chat needs it to check that incoming messages really come from Twilio.",
  missing_sender:
    "Enter the Twilio number customers text, in international format (e.g. +5511912345678), or a Messaging Service SID (MG…).",
  invalid_sender:
    "The sender must be a Twilio number in international format, starting with + and the country code (e.g. +5511912345678), or a Messaging Service SID (MG followed by 32 letters and digits).",
  incomplete_api_key: "Fill in both the API key SID and the API key secret, or leave both empty.",
  invalid_api_key_sid:
    "That does not look like an API key SID: it is SK followed by 32 letters and digits.",
};

export function readSettings(
  config: HayConfigRuntimeAPI,
): { settings: TwilioSettings } | { problem: SettingsProblem } {
  const text = (key: string) => config.getOptional<string>(key)?.trim() || "";
  const accountSid = text("accountSid");
  const authToken = text("authToken");
  const senderRaw = text("sender");
  const apiKeySid = text("apiKeySid");
  const apiKeySecret = text("apiKeySecret");

  if (!accountSid) return { problem: "missing_account_sid" };
  if (!isAccountSid(accountSid)) return { problem: "invalid_account_sid" };
  if (!authToken) return { problem: "missing_auth_token" };
  if (!senderRaw) return { problem: "missing_sender" };
  const sender = parseSender(senderRaw);
  if (!sender) return { problem: "invalid_sender" };
  if (Boolean(apiKeySid) !== Boolean(apiKeySecret)) return { problem: "incomplete_api_key" };
  if (apiKeySid && !isApiKeySid(apiKeySid)) return { problem: "invalid_api_key_sid" };

  const rest: TwilioCredentials = apiKeySid
    ? { accountSid, username: apiKeySid, password: apiKeySecret }
    : { accountSid, username: accountSid, password: authToken };
  return { settings: { accountSid, authToken, rest, sender } };
}

/**
 * The URL the merchant pastes into Twilio ("A message comes in"): core's
 * per-org proxy route for this plugin. Null without a usable public API URL.
 * Signatures are checked against exactly this URL.
 */
export function webhookUrl(
  publicUrl: string | undefined,
  pluginId: string | undefined,
  orgId: string,
): string | null {
  if (!publicUrl || !pluginId) return null;
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const base = publicUrl.trim().replace(/\/+$/, "");
  return `${base}/v1/plugins/${encodeURIComponent(pluginId)}/webhook?organizationId=${encodeURIComponent(orgId)}`;
}
