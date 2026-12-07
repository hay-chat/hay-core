import { describe, expect, it, vi } from "vitest";
import { DELIVERY_BUDGET_MS, PART_SPACING_MS, deliverHandler, phoneFrom } from "./deliver.js";
import { OptOutStore } from "./opt-outs.js";
import { TwilioApi } from "./twilio-api.js";
import type { TwilioSettings } from "./settings.js";
import {
  ACCOUNT_SID,
  AUTH_TOKEN,
  CUSTOMER,
  OUR_NUMBER,
  SERVICE_SID,
  created,
  fail,
  fakeLogger,
  fakeResponse,
  fakeState,
  twilioStub,
  type TwilioReply,
} from "./test/fakes.js";

const SETTINGS: TwilioSettings = {
  accountSid: ACCOUNT_SID,
  authToken: AUTH_TOKEN,
  rest: { accountSid: ACCOUNT_SID, username: ACCOUNT_SID, password: AUTH_TOKEN },
  sender: { kind: "number", phoneNumber: OUR_NUMBER },
};

const sid = (n: number) => `SM${String(n).padStart(32, "0")}`;
const LONG_PARAGRAPH = "This is a sentence about your order. ".repeat(14).trim(); // ~520 GSM chars

async function deliver(
  body: Record<string, unknown>,
  replies: TwilioReply[],
  {
    configured = true,
    settings = SETTINGS,
    optOuts = new OptOutStore(fakeState().state) as OptOutStore | null,
  }: { configured?: boolean; settings?: TwilioSettings; optOuts?: OptOutStore | null } = {},
) {
  const { fetchImpl, calls } = twilioStub({ "Messages.json": replies });
  const api = new TwilioApi(settings.rest, fetchImpl);
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const { response, out } = fakeResponse();
  await deliverHandler(
    { body: { to: `sms:${CUSTOMER}`, messageId: "m1", conversationId: "c1", ...body }, headers: {} },
    response,
    {
      getClient: () => (configured ? { api, settings } : null),
      getOptOuts: () => optOuts,
      logger: fakeLogger(),
      sleep,
      now: () => clock,
    },
  );
  return { out, calls, sleep, elapsed: clock, optOuts };
}

describe("Twilio /deliver", () => {
  it("sends the reply from the configured number and returns the message SID", async () => {
    const { out, calls } = await deliver({ content: "Your order shipped today." }, [created(sid(1))]);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].path).toBe(`/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`);
    expect(Object.fromEntries(calls[0].form)).toEqual({
      To: CUSTOMER,
      Body: "Your order shipped today.",
      From: OUR_NUMBER,
    });
    expect(out).toMatchObject({ statusCode: 200, body: { success: true, providerMessageId: sid(1) } });
  });

  it("sends through a Messaging Service when one is configured", async () => {
    const settings: TwilioSettings = { ...SETTINGS, sender: { kind: "service", serviceSid: SERVICE_SID } };
    const { calls } = await deliver({ content: "hi" }, [created(sid(1))], { settings });
    expect(Object.fromEntries(calls[0].form)).toEqual({
      To: CUSTOMER,
      Body: "hi",
      MessagingServiceSid: SERVICE_SID,
    });
  });

  it("normalises typographic characters so the SMS stays GSM-7", async () => {
    const { calls } = await deliver({ content: "It’s on its way — “soon”" }, [created(sid(1))]);
    expect(calls[0].form.get("Body")).toBe('It\'s on its way - "soon"');
  });

  it("splits a long reply into SMS-sized messages, spaced out, and returns the last SID", async () => {
    const { out, calls, sleep } = await deliver(
      { content: [LONG_PARAGRAPH, LONG_PARAGRAPH, LONG_PARAGRAPH].join("\n\n") },
      [created(sid(1)), created(sid(2)), created(sid(3))],
    );
    expect(calls).toHaveLength(3);
    expect(sleep).toHaveBeenCalledWith(PART_SPACING_MS);
    expect(out.body).toEqual({ success: true, providerMessageId: sid(3) });
  });

  it("never messages a number on the opt-out list", async () => {
    const optOuts = new OptOutStore(fakeState().state);
    await optOuts.optOut(CUSTOMER);
    const { out, calls } = await deliver({ content: "hi" }, [], { optOuts });
    expect(calls).toHaveLength(0);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "recipient_opted_out" } });
  });

  it("does not send when the opt-out list cannot be read, and lets core retry", async () => {
    const { state } = fakeState();
    vi.mocked(state.get).mockRejectedValue(new Error("core down"));
    const { out, calls } = await deliver({ content: "hi" }, [], { optOuts: new OptOutStore(state) });
    expect(calls).toHaveLength(0);
    expect(out).toMatchObject({ statusCode: 503, body: { error: "opt_out_check_failed" } });
  });

  it("sends nothing when the worker has no opt-out list at all (fails closed, final)", async () => {
    const { out, calls } = await deliver({ content: "hi" }, [created(sid(1))], { optOuts: null });
    expect(calls).toHaveLength(0);
    expect(out).toMatchObject({ statusCode: 500, body: { success: false, error: "opt_out_list_unavailable" } });
  });

  it("remembers a 21610 (unsubscribed recipient) and reports it without a retry", async () => {
    const { out, optOuts } = await deliver({ content: "hi" }, [
      fail(400, 21610, "Attempt to send to unsubscribed recipient"),
    ]);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "recipient_opted_out" } });
    expect(await optOuts?.isOptedOut(CUSTOMER)).toBe(true);
  });

  it("reports refused credentials without a retry", async () => {
    const { out } = await deliver({ content: "hi" }, [fail(401, 20003, "Authenticate")]);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "credentials_invalid" } });
  });

  it("reports an invalid destination with Twilio's code, without a retry", async () => {
    const { out } = await deliver({ content: "hi" }, [fail(400, 21211, "Invalid 'To' Phone Number")]);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "twilio_21211" } });
  });

  it("waits out a short rate limit and retries", async () => {
    const { out, sleep, calls } = await deliver({ content: "hi" }, [
      fail(429, 20429, "Too Many Requests", "2"),
      created(sid(4)),
    ]);
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(calls).toHaveLength(2);
    expect(out.body).toEqual({ success: true, providerMessageId: sid(4) });
  });

  it("hands a long rate limit back to core as a retryable 429", async () => {
    const { out, sleep } = await deliver({ content: "hi" }, [fail(429, 20429, "Too Many Requests", "30")]);
    expect(sleep).not.toHaveBeenCalled();
    expect(out.statusCode).toBe(429);
    expect(out.headers["Retry-After"]).toBe("30");
    expect(out.body).toEqual({ success: false, error: "rate_limited", retryAfter: 30 });
  });

  it("does not retry a Twilio server error: the message may have been queued", async () => {
    const { out, calls } = await deliver({ content: "hi" }, [fail(500, undefined, "Internal error")]);
    expect(calls).toHaveLength(1);
    expect(out).toMatchObject({ statusCode: 500, body: { success: false, error: "delivery_unconfirmed" } });
  });

  it("does not retry a timeout or a dropped connection", async () => {
    const timeout = await deliver({ content: "hi" }, [{ timeout: true }]);
    expect(timeout.out).toMatchObject({ statusCode: 500, body: { error: "delivery_unconfirmed" } });
    const dropped = await deliver({ content: "hi" }, [{ networkError: "socket hang up" }]);
    expect(dropped.out).toMatchObject({ statusCode: 500, body: { error: "delivery_unconfirmed" } });
  });

  it("lets core retry when Twilio could not be reached at all", async () => {
    const { out } = await deliver({ content: "hi" }, [{ networkError: "fetch failed", code: "ENOTFOUND" }]);
    expect(out).toMatchObject({ statusCode: 503, body: { success: false, error: "twilio_unreachable" } });
  });

  it("reports a partial delivery instead of a retry that would repeat the first part", async () => {
    const { out } = await deliver({ content: [LONG_PARAGRAPH, LONG_PARAGRAPH].join("\n\n") }, [
      created(sid(1)),
      fail(500, undefined, "Internal error"),
    ]);
    expect(out).toMatchObject({
      statusCode: 200,
      body: { success: false, error: "partial_delivery", providerMessageId: sid(1) },
    });
  });

  it("stops within the delivery budget, well before core's 30 s timeout", async () => {
    const { out, calls, elapsed } = await deliver(
      { content: [LONG_PARAGRAPH, LONG_PARAGRAPH, LONG_PARAGRAPH].join("\n\n") },
      [created(sid(1)), fail(429, 20429, "Too Many Requests", "21"), created(sid(2)), created(sid(3))],
    );
    expect(elapsed).toBeLessThanOrEqual(DELIVERY_BUDGET_MS);
    expect(calls).toHaveLength(2);
    expect(out.body).toEqual({ success: false, error: "partial_delivery", providerMessageId: sid(1) });
  });

  it("refuses a file-only reply without a retry (text only)", async () => {
    const { out, calls } = await deliver(
      { content: "", attachments: [{ name: "a.pdf", type: "application/pdf", url: "https://x" }] },
      [],
    );
    expect(calls).toHaveLength(0);
    expect(out).toMatchObject({ statusCode: 200, body: { success: false, error: "attachment_type_not_supported" } });
  });

  it("refuses an empty reply", async () => {
    const { out } = await deliver({ content: "  " }, []);
    expect(out).toMatchObject({ statusCode: 400, body: { error: "empty_message" } });
  });

  it.each([
    ["another channel", `telegram:${CUSTOMER}`],
    ["a bare number without the sms: prefix", CUSTOMER],
    ["a number without +", "sms:5511912345678"],
    ["a number starting with +0", "sms:+0511912345678"],
    ["a number that is too long", "sms:+5511912345678901"],
    ["letters", "sms:+55abc"],
    ["a number with spaces", "sms:+55 11 91234 5678"],
  ])("rejects %s as recipient", async (_label, to) => {
    const { out, calls } = await deliver({ to, content: "hi" }, []);
    expect(out).toMatchObject({ statusCode: 400, body: { error: "invalid_recipient" } });
    expect(calls).toHaveLength(0);
  });

  it("reads the number from an sms: address", () => {
    expect(phoneFrom(`sms:${CUSTOMER}`)).toBe(CUSTOMER);
  });

  it("answers 503 while the channel is not configured", async () => {
    const { out } = await deliver({ content: "hi" }, [], { configured: false });
    expect(out.statusCode).toBe(503);
  });
});
