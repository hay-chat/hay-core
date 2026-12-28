import { describe, expect, it, vi } from "vitest";
import { EMPTY_TWIML, webhookHandler } from "./webhook.js";
import { OptOutStore } from "./opt-outs.js";
import { expectedSignature, parseForm } from "./signature.js";
import type { MessageReceiver } from "./plugin-api.js";
import type { TwilioSettings } from "./settings.js";
import {
  ACCOUNT_SID,
  AUTH_TOKEN,
  CUSTOMER,
  OUR_NUMBER,
  SERVICE_SID,
  fakeLogger,
  fakeResponse,
  fakeState,
} from "./test/fakes.js";

const URL_ = "https://api.hay.test/v1/plugins/hay-channel-sms-twilio/webhook?organizationId=org-1";

const NUMBER_SETTINGS: TwilioSettings = {
  accountSid: ACCOUNT_SID,
  authToken: AUTH_TOKEN,
  rest: { accountSid: ACCOUNT_SID, username: ACCOUNT_SID, password: AUTH_TOKEN },
  sender: { kind: "number", phoneNumber: OUR_NUMBER },
};

function inbound(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const params: Record<string, string | undefined> = {
    MessageSid: "SM0123456789abcdef0123456789abcdef",
    SmsSid: "SM0123456789abcdef0123456789abcdef",
    AccountSid: ACCOUNT_SID,
    From: CUSTOMER,
    To: OUR_NUMBER,
    Body: "Where is my order?",
    NumMedia: "0",
    NumSegments: "1",
    FromCountry: "BR",
    ...overrides,
  };
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)) as Record<
    string,
    string
  >;
}

async function post(
  params: Record<string, string>,
  {
    signature,
    settings = NUMBER_SETTINGS,
    url = URL_,
    signedUrl = URL_,
    contentType = "application/x-www-form-urlencoded",
    extraHeaders = {},
    receiver = { receive: vi.fn(async () => ({ deduped: false })) } as MessageReceiver,
    optOuts = new OptOutStore(fakeState().state) as OptOutStore | null,
    logger = fakeLogger(),
  }: {
    signature?: string | null;
    settings?: TwilioSettings | null;
    url?: string | null;
    signedUrl?: string;
    contentType?: string;
    extraHeaders?: Record<string, string>;
    receiver?: MessageReceiver;
    optOuts?: OptOutStore | null;
    logger?: ReturnType<typeof fakeLogger>;
  } = {},
) {
  const rawBody = new URLSearchParams(params).toString();
  const sig =
    signature === undefined ? expectedSignature(AUTH_TOKEN, signedUrl, parseForm(rawBody)) : signature;
  const { response, out } = fakeResponse();
  await webhookHandler(
    {
      rawBody,
      headers: {
        "content-type": contentType,
        ...(sig === null ? {} : { "x-twilio-signature": sig }),
        ...extraHeaders,
      },
    },
    response,
    {
      getSettings: () => settings,
      getWebhookUrl: () => url,
      getOptOuts: () => optOuts,
      receiver,
      logger,
    },
  );
  return { out, receiver, logger };
}

const isTwiml = (out: { statusCode: number; body: unknown; headers: Record<string, string> }) =>
  out.statusCode === 200 && out.body === EMPTY_TWIML && out.headers["Content-Type"] === "text/xml";

describe("Twilio inbound webhook: authentication", () => {
  it("forwards a correctly signed SMS without claiming the number as a verified identity", async () => {
    const { out, receiver } = await post(inbound());
    expect(isTwiml(out)).toBe(true);
    expect(receiver.receive).toHaveBeenCalledWith({
      from: `sms:${CUSTOMER}`,
      content: "Where is my order?",
      channel: "sms",
      senderType: "customer",
      metadata: expect.objectContaining({
        mid: "SM0123456789abcdef0123456789abcdef",
        phone: null,
        smsFrom: CUSTOMER,
        twilioMessageSid: "SM0123456789abcdef0123456789abcdef",
        to: OUR_NUMBER,
        fromCountry: "BR",
      }),
    });
  });

  it("rejects a request without a signature before anything else, logged at debug", async () => {
    const logger = fakeLogger();
    const { out, receiver } = await post(inbound(), { signature: null, settings: null, logger });
    expect(out.statusCode).toBe(403);
    expect(receiver.receive).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalled();
  });

  it("rejects a wrong signature", async () => {
    const { out, receiver } = await post(inbound(), { signature: "bm90IGEgc2lnbmF0dXJl" });
    expect(out.statusCode).toBe(403);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("rejects a request signed with another token", async () => {
    const rawBody = new URLSearchParams(inbound()).toString();
    const forged = expectedSignature("0".repeat(32), URL_, parseForm(rawBody));
    const { out } = await post(inbound(), { signature: forged });
    expect(out.statusCode).toBe(403);
  });

  it("rejects a request signed for another URL (another organization)", async () => {
    const { out, receiver } = await post(inbound(), { signedUrl: URL_.replace("org-1", "org-2") });
    expect(out.statusCode).toBe(403);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("rejects a body changed after signing", async () => {
    const rawBody = new URLSearchParams(inbound()).toString();
    const signature = expectedSignature(AUTH_TOKEN, URL_, parseForm(rawBody));
    const { out, receiver } = await post(inbound({ Body: "Refund me" }), { signature });
    expect(out.statusCode).toBe(403);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("rejects shared-key signatures, which this plugin does not support", async () => {
    const { out } = await post(inbound(), {
      extraHeaders: { "x-twilio-webhooks-signature-settings": "key=abc,algorithm=HMAC_SHA256" },
    });
    expect(out.statusCode).toBe(403);
  });

  it("rejects a JSON body", async () => {
    const { out } = await post(inbound(), { contentType: "application/json" });
    expect(out.statusCode).toBe(403);
  });

  it("answers 503 to a signed request while the channel is not configured", async () => {
    const { out } = await post(inbound(), { settings: null });
    expect(out.statusCode).toBe(503);
    const { out: noUrl } = await post(inbound(), { url: null });
    expect(noUrl.statusCode).toBe(503);
  });
});

describe("Twilio inbound webhook: filtering", () => {
  it.each([
    ["another account", inbound({ AccountSid: `AC${"9".repeat(32)}` })],
    ["a message without a MessageSid", inbound({ MessageSid: undefined })],
    ["a WhatsApp sender", inbound({ From: `whatsapp:${CUSTOMER}` })],
    ["an alphanumeric sender", inbound({ From: "MYSHOP" })],
    ["a message to another number", inbound({ To: "+15005550009" })],
    ["an empty message", inbound({ Body: "  " })],
  ])("acknowledges and drops %s", async (_label, params) => {
    const { out, receiver } = await post(params);
    expect(isTwiml(out)).toBe(true);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("matches a Messaging Service by its SID", async () => {
    const settings: TwilioSettings = {
      ...NUMBER_SETTINGS,
      sender: { kind: "service", serviceSid: SERVICE_SID },
    };
    const { receiver } = await post(inbound({ MessagingServiceSid: SERVICE_SID, To: "+15005550009" }), {
      settings,
    });
    expect(receiver.receive).toHaveBeenCalled();
    const other = await post(inbound({ MessagingServiceSid: `MG${"d".repeat(32)}` }), { settings });
    expect(other.receiver.receive).not.toHaveBeenCalled();
  });

  it("describes MMS media so a picture-only message still gets an answer", async () => {
    const { receiver } = await post(
      inbound({
        Body: "Is this damaged?",
        NumMedia: "2",
        MediaUrl0: "https://api.twilio.com/m0",
        MediaContentType0: "image/jpeg",
        MediaUrl1: "https://api.twilio.com/m1",
        MediaContentType1: "image/png",
      }),
    );
    expect(receiver.receive).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "[Customer sent a photo]\nIs this damaged?",
        metadata: expect.objectContaining({ mediaPlaceholder: true }),
      }),
    );
  });

  it("acknowledges a redelivered message core already has", async () => {
    const receiver = { receive: vi.fn(async () => ({ deduped: true })) };
    const { out } = await post(inbound(), { receiver });
    expect(isTwiml(out)).toBe(true);
  });

  it("answers 500 when core fails", async () => {
    const receiver = {
      receive: vi.fn(async () => {
        throw new Error("Plugin API call failed: 500");
      }),
    };
    const { out } = await post(inbound(), { receiver });
    expect(out.statusCode).toBe(500);
  });
});

describe("Twilio inbound webhook: STOP / START / HELP", () => {
  it("records STOP without forwarding it, and drops later messages from that number", async () => {
    const optOuts = new OptOutStore(fakeState().state);
    const stop = await post(inbound({ Body: "STOP" }), { optOuts });
    expect(isTwiml(stop.out)).toBe(true);
    expect(stop.receiver.receive).not.toHaveBeenCalled();
    expect(await optOuts.isOptedOut(CUSTOMER)).toBe(true);

    const later = await post(inbound({ Body: "where is my order" }), { optOuts });
    expect(later.receiver.receive).not.toHaveBeenCalled();
  });

  it("uses OptOutType for the merchant's own keywords", async () => {
    const optOuts = new OptOutStore(fakeState().state);
    const { receiver } = await post(inbound({ Body: "PARAR", OptOutType: "STOP" }), { optOuts });
    expect(receiver.receive).not.toHaveBeenCalled();
    expect(await optOuts.isOptedOut(CUSTOMER)).toBe(true);
  });

  it("clears the opt-out on START without forwarding it", async () => {
    const optOuts = new OptOutStore(fakeState().state);
    await optOuts.optOut(CUSTOMER);
    const { receiver } = await post(inbound({ Body: "start" }), { optOuts });
    expect(receiver.receive).not.toHaveBeenCalled();
    expect(await optOuts.isOptedOut(CUSTOMER)).toBe(false);
    const next = await post(inbound({ Body: "hi again" }), { optOuts });
    expect(next.receiver.receive).toHaveBeenCalled();
  });

  it("leaves HELP to Twilio's own reply", async () => {
    const { out, receiver } = await post(inbound({ Body: "HELP" }));
    expect(isTwiml(out)).toBe(true);
    expect(receiver.receive).not.toHaveBeenCalled();
  });

  it("forwards a sentence that merely contains a keyword", async () => {
    const { receiver } = await post(inbound({ Body: "Please stop my subscription order" }));
    expect(receiver.receive).toHaveBeenCalled();
  });

  it("answers 500 when an opt-out cannot be recorded", async () => {
    const { state } = fakeState();
    vi.mocked(state.get).mockRejectedValue(new Error("core down"));
    const { out } = await post(inbound({ Body: "STOP" }), { optOuts: new OptOutStore(state) });
    expect(out.statusCode).toBe(500);
  });

  it("still forwards a message when the opt-out list cannot be read (delivery checks again)", async () => {
    const { state } = fakeState();
    vi.mocked(state.get).mockRejectedValue(new Error("core down"));
    const { receiver } = await post(inbound(), { optOuts: new OptOutStore(state) });
    expect(receiver.receive).toHaveBeenCalled();
  });
});
