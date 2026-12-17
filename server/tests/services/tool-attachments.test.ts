import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * x-hay-attachments: the customer's files, as short-lived signed links, in the
 * tool properties that ask for them.
 */

jest.mock("@server/config/env", () => ({
  config: { jwt: { secret: "tool-attachments-test-secret" } },
  getApiUrl: () => "https://api.example.test",
}));
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/database/data-source", () => ({ AppDataSource: {} }));
jest.mock("@server/services/storage.service", () => ({
  CONVERSATION_MEDIA_FOLDER: "conversation-media",
}));

const mockFind = jest.fn<(options: unknown) => Promise<Array<Record<string, unknown>>>>();
jest.mock("@server/entities/upload.entity", () => ({ Upload: { find: mockFind } }));

import {
  MAX_TOOL_ATTACHMENTS,
  TOOL_ATTACHMENT_URL_TTL_SECONDS,
  customerFilesFor,
  injectToolAttachments,
  scrubSignedMediaUrls,
} from "@server/services/core/tool-attachments";
import {
  dropAttachmentArguments,
  forPlanner,
  withoutAttachmentProperties,
} from "@server/services/core/tool-attachment-schema";
import { verifyMediaSignature } from "@server/services/media-url.service";
import type { MessageAttachment } from "@server/database/entities/message.entity";

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const file = (n: number, extra: Partial<MessageAttachment> = {}): MessageAttachment => ({
  id: id(n),
  name: `shot-${n}.png`,
  url: `https://api.example.test/v1/media/${id(n)}`,
  type: "image/png",
  size: 1000 + n,
  ...extra,
});
const customer = (...attachments: MessageAttachment[]) => ({ type: "Customer", attachments });

function conversation(messages: unknown[]) {
  return {
    id: "conv-1",
    organization_id: "org-1",
    getMessages: async () => messages as never,
  };
}

/** Every upload exists, stored for the conversation, unless a test says otherwise. */
function everyUploadStored(scanStatus: string | null = null) {
  mockFind.mockImplementation(async (options) => {
    const where = (options as { where: { id: { _value: string[] } } }).where;
    return where.id._value.map((uploadId) => ({ id: uploadId, scanStatus }));
  });
}

const SCHEMA = {
  type: "object",
  required: ["title", "screenshots"],
  properties: {
    title: { type: "string" },
    screenshots: { type: "array", "x-hay-attachments": true },
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  everyUploadStored();
});

describe("customerFilesFor", () => {
  it("returns the customer's files with signed links that verify and expire", async () => {
    const [first] = await customerFilesFor(conversation([customer(file(1))]), NOW);

    expect(first).toMatchObject({ id: id(1), name: "shot-1.png", type: "image/png", size: 1001 });
    const url = new URL(first.url);
    expect(url.pathname).toBe(`/v1/media/${id(1)}`);
    const expires = url.searchParams.get("expires");
    expect(Number(expires)).toBe(Math.floor(NOW / 1000) + TOOL_ATTACHMENT_URL_TTL_SECONDS);
    expect(verifyMediaSignature(id(1), expires, url.searchParams.get("sig"), NOW)).toBe(true);
    expect(
      verifyMediaSignature(id(1), expires, url.searchParams.get("sig"), NOW + 2 * 3600_000),
    ).toBe(false);
  });

  it("looks files up only in this organization and conversation", async () => {
    await customerFilesFor(conversation([customer(file(1))]), NOW);
    expect(mockFind.mock.calls[0][0]).toMatchObject({
      where: { organizationId: "org-1", conversationId: "conv-1", folder: "conversation-media" },
    });
  });

  it("ignores files the customer did not send", async () => {
    const files = await customerFilesFor(
      conversation([
        { type: "BotAgent", attachments: [file(1)] },
        { type: "HumanAgent", attachments: [file(2)] },
        customer(file(3)),
      ]),
      NOW,
    );
    expect(files.map((f) => f.id)).toEqual([id(3)]);
  });

  it("drops images withheld for privacy and files whose analysis has not finished", async () => {
    const files = await customerFilesFor(
      conversation([
        customer(
          file(1, { analysis: { status: "done", class: "card", withheld: true } }),
          file(2, { analysis: { status: "pending" } }),
          file(3, { analysis: { status: "failed" } }),
          file(4, { analysis: { status: "done", class: "screenshot" } }),
          file(5, { analysis: { status: "skipped", reason: "disabled" } }),
          file(6),
        ),
      ]),
      NOW,
    );
    expect(files.map((f) => f.id).sort()).toEqual([id(4), id(5), id(6)]);
  });

  it("drops files the virus scan has not cleared, on the message and on the upload", async () => {
    const onMessage = await customerFilesFor(
      conversation([
        customer(
          file(1, { scan: "pending" }),
          file(2, { scan: "infected" }),
          file(3, { scan: "clean" }),
        ),
      ]),
      NOW,
    );
    expect(onMessage.map((f) => f.id)).toEqual([id(3)]);

    everyUploadStored("pending");
    expect(await customerFilesFor(conversation([customer(file(1))]), NOW)).toEqual([]);
  });

  it("drops files that are not stored in Hay for this conversation", async () => {
    mockFind.mockResolvedValue([{ id: id(1), scanStatus: null }]);
    const files = await customerFilesFor(
      conversation([customer(file(1), file(2, { url: "https://cdn.other.test/x.png" }))]),
      NOW,
    );
    expect(files.map((f) => f.id)).toEqual([id(1)]);
  });

  it("keeps the newest few, newest first", async () => {
    const many = Array.from({ length: MAX_TOOL_ATTACHMENTS + 3 }, (_, i) => file(i + 1));
    const files = await customerFilesFor(conversation(many.map((f) => customer(f))), NOW);
    expect(files).toHaveLength(MAX_TOOL_ATTACHMENTS);
    expect(files[0].id).toBe(id(MAX_TOOL_ATTACHMENTS + 3));
    expect(files[MAX_TOOL_ATTACHMENTS - 1].id).toBe(id(4));
  });

  it("is empty, without a lookup, when the customer sent nothing", async () => {
    expect(await customerFilesFor(conversation([{ type: "Customer" }]), NOW)).toEqual([]);
    expect(mockFind).not.toHaveBeenCalled();
  });
});

describe("injectToolAttachments", () => {
  it("fills the marked property and leaves the others alone", async () => {
    const args = await injectToolAttachments(
      conversation([customer(file(1))]),
      { title: "Bug" },
      SCHEMA,
    );
    expect(args.title).toBe("Bug");
    expect(args.screenshots).toEqual([expect.objectContaining({ id: id(1) })]);
  });

  it("overrides whatever the model sent", async () => {
    const args = await injectToolAttachments(
      conversation([customer(file(1))]),
      { title: "Bug", screenshots: [{ url: "https://evil.test/x.png" }] },
      SCHEMA,
    );
    expect(JSON.stringify(args.screenshots)).not.toContain("evil.test");
  });

  it("passes an empty array when there are no files", async () => {
    const args = await injectToolAttachments(conversation([]), { title: "Bug" }, SCHEMA);
    expect(args.screenshots).toEqual([]);
  });

  it("does nothing, and reads nothing, when no property is marked", async () => {
    const getMessages = jest.fn(async () => []);
    const input = { title: "Bug" };
    const args = await injectToolAttachments(
      { id: "c", organization_id: "o", getMessages } as never,
      input,
      { type: "object", properties: { title: { type: "string" }, other: {} } },
    );
    expect(args).toBe(input);
    expect(getMessages).not.toHaveBeenCalled();
  });
});

describe("what the model sees", () => {
  it("hides the marked property and its required entry, and says files go along", () => {
    const view = forPlanner("Create a bug report.", SCHEMA);
    expect(Object.keys(view.inputSchema.properties as object)).toEqual(["title"]);
    expect(view.inputSchema.required).toEqual(["title"]);
    expect(view.description).toContain("Create a bug report.");
    expect(view.description).toContain("attached to this tool automatically");
  });

  it("leaves other tools exactly as they are", () => {
    const plain = { type: "object", properties: { a: {} } };
    expect(forPlanner("Plain.", plain)).toEqual({ description: "Plain.", inputSchema: plain });
  });

  it("returns one schema object per input so validators stay cached", () => {
    expect(withoutAttachmentProperties(SCHEMA)).toBe(withoutAttachmentProperties(SCHEMA));
  });

  it("drops the model's own value before the call is stored", () => {
    const args: Record<string, unknown> = { title: "Bug", screenshots: ["x"] };
    dropAttachmentArguments(SCHEMA, args);
    expect(args).toEqual({ title: "Bug" });
  });
});

describe("scrubSignedMediaUrls", () => {
  it("turns signed media links in a result back into the stable form", () => {
    const signed = `https://api.example.test/v1/media/${id(1)}?expires=1790000000&sig=abc_DEF-1`;
    const scrubbed = scrubSignedMediaUrls([{ type: "text", text: `Attached ${signed} ok` }]);
    expect(JSON.stringify(scrubbed)).not.toContain("sig=");
    expect(JSON.stringify(scrubbed)).toContain(`https://api.example.test/v1/media/${id(1)} ok`);
  });
});
