import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Hay } from "../dist/index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const config = { apiKey: "key", organizationId: "org-1", baseUrl: "https://hay.example.com/" };

function mockFetch(response = new Response("{}")) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, method: init.method, body: JSON.parse(init.body) });
    return response;
  };
  return calls;
}

test("sends each call to its endpoint with the API key and organization", async () => {
  const calls = mockFetch();
  const hay = new Hay(config);
  await hay.conversations.addSecrets("conv-1", { auth: "token" });
  await hay.conversations.addContext("conv-1", { plan: "pro" });
  await hay.customers.addContext("user-1", { name: "Alice" });

  assert.deepEqual(
    calls.map(({ url, body }) => ({ url, body })),
    [
      {
        url: "https://hay.example.com/v1/conversations.addSecrets",
        body: { id: "conv-1", secrets: { auth: "token" } },
      },
      {
        url: "https://hay.example.com/v1/conversations.addContext",
        body: { id: "conv-1", context: { plan: "pro" } },
      },
      {
        url: "https://hay.example.com/v1/customers.addContext",
        body: { externalId: "user-1", context: { name: "Alice" } },
      },
    ],
  );
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.equal(call.headers.Authorization, "Bearer key");
    assert.equal(call.headers["X-Organization-Id"], "org-1");
  }
});

test("throws with the status and body when the API refuses", async () => {
  mockFetch(new Response("Conversation not found", { status: 404 }));
  await assert.rejects(
    new Hay(config).conversations.addContext("conv-1", {}),
    /conversations\.addContext failed \(404\): Conversation not found/,
  );
});

test("requires apiKey, organizationId and baseUrl", () => {
  for (const key of Object.keys(config)) {
    assert.throws(() => new Hay({ ...config, [key]: undefined }), /are required/);
  }
});

test("refuses a base URL that would send the API key in the clear", () => {
  assert.throws(() => new Hay({ ...config, baseUrl: "http://hay.example.com" }), /https/);
  assert.throws(() => new Hay({ ...config, baseUrl: "not a url" }), /valid URL/);
  assert.doesNotThrow(() => new Hay({ ...config, baseUrl: "http://localhost:3001" }));
  assert.doesNotThrow(() => new Hay({ ...config, baseUrl: "https://hay.example.com" }));
});
