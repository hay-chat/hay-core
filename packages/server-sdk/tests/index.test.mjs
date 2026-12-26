import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { Hay, customerIdentitySignature, signCustomerIdentity } from "../dist/index.js";

// Also checked by the server's own tests (webchat-identity.test.ts), so what
// this package signs is what the server verifies.
const vectors = JSON.parse(
  readFileSync(new URL("./identity-vectors.json", import.meta.url), "utf8"),
);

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

test("signs a customer identity the way the server verifies it", () => {
  for (const vector of vectors.cases) {
    assert.equal(
      customerIdentitySignature(
        vectors.secret,
        vector.customerExternalId,
        vector.customerExternalIdExpiresAt,
      ),
      vector.customerExternalIdSignature,
    );
  }
});

test("signCustomerIdentity expires in an hour unless told otherwise", () => {
  const before = Math.floor(Date.now() / 1000);
  const identity = signCustomerIdentity("secret", "user-1");
  const after = Math.floor(Date.now() / 1000);

  assert.equal(identity.customerExternalId, "user-1");
  assert.ok(identity.customerExternalIdExpiresAt >= before + 3600);
  assert.ok(identity.customerExternalIdExpiresAt <= after + 3600);
  assert.equal(
    identity.customerExternalIdSignature,
    customerIdentitySignature("secret", "user-1", identity.customerExternalIdExpiresAt),
  );
  assert.deepEqual(Object.keys(identity).sort(), [
    "customerExternalId",
    "customerExternalIdExpiresAt",
    "customerExternalIdSignature",
  ]);

  const short = signCustomerIdentity("secret", "user-1", { expiresInSeconds: 300 });
  assert.ok(short.customerExternalIdExpiresAt <= after + 301);
});

test("signCustomerIdentity refuses a missing secret or id and a lifetime past 24 hours", () => {
  assert.throws(() => signCustomerIdentity("", "user-1"), /are required/);
  assert.throws(() => signCustomerIdentity("secret", ""), /are required/);
  for (const expiresInSeconds of [0, -5, 1.5, 86401, Number.NaN]) {
    assert.throws(
      () => signCustomerIdentity("secret", "user-1", { expiresInSeconds }),
      /1 to 86400/,
    );
  }
  assert.doesNotThrow(() => signCustomerIdentity("secret", "user-1", { expiresInSeconds: 86400 }));
});
