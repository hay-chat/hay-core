import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";

const config = { organizationId: "org-1", baseUrl: "https://hay.example.com/" };

/** A fresh copy of the SDK: it keeps its loading state in the module. */
let copy = 0;
const load = () => import(`../dist/index.js?copy=${copy++}`);

/** The little of a page the SDK touches. `run()` plays widget.js arriving. */
function page({ readyState = "complete", existingTag = null } = {}) {
  const scripts = [];
  const listeners = {};
  const calls = [];
  const record =
    (name) =>
    (...args) => {
      calls.push([name, ...args]);
      return name === "highlight";
    };
  globalThis.window = {};
  globalThis.document = {
    readyState,
    head: { appendChild: (script) => scripts.push(script) },
    createElement: () => ({ remove() {} }),
    querySelector: () => existingTag,
    addEventListener: (name, fn) => (listeners[name] = fn),
  };
  const install = () =>
    Object.assign((window.HayChat ??= {}), {
      addContext: record("addContext"),
      addPrivateContext: record("addPrivateContext"),
      setCustomer: record("setCustomer"),
      grantConsent: record("grantConsent"),
      revokeConsent: record("revokeConsent"),
      registerTool: record("registerTool"),
      unregisterTool: record("unregisterTool"),
      setTeaserMessage: record("setTeaserMessage"),
      highlight: record("highlight"),
    });
  return { scripts, listeners, calls, install };
}

afterEach(() => {
  delete globalThis.window;
  delete globalThis.document;
});

test("init hands the widget its config and loads widget.js once", async () => {
  const { scripts, install } = page();
  const hay = await load();
  const first = hay.init(config);
  const second = hay.init({ ...config, organizationId: "other" });

  assert.equal(first, second);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, "https://hay.example.com/v1/webchat/widget.js");
  assert.equal(scripts[0].async, true);
  assert.deepEqual(window.HayChat.config, config);

  install();
  scripts[0].onload();
  await first;
});

test("calls made before the widget has loaded run in order once it has", async () => {
  const { scripts, calls, install } = page();
  const hay = await load();
  const tool = { name: "cart", description: "Reads the cart", execute: () => ({}) };

  hay.addContext("plan", "pro");
  const loaded = hay.init(config);
  hay.registerTool(tool);
  hay.setTeaserMessage("Hi");
  hay.setCustomer(null);
  assert.equal(hay.highlight("#cart"), false);
  assert.deepEqual(calls, []);

  install();
  scripts[0].onload();
  await loaded;
  hay.grantConsent();

  assert.deepEqual(calls, [
    ["addContext", "plan", "pro"],
    ["registerTool", tool],
    ["setTeaserMessage", "Hi"],
    ["setCustomer", null],
    ["grantConsent"],
  ]);
  assert.equal(hay.highlight("#cart", "Cart"), true);
});

test("waits for the page to be parsed, when the widget starts", async () => {
  const { scripts, listeners, calls, install } = page({ readyState: "loading" });
  const hay = await load();
  hay.init(config);
  hay.addContext("plan", "pro");

  scripts[0].onload();
  assert.deepEqual(calls, []);

  install();
  listeners.DOMContentLoaded();
  assert.deepEqual(calls, [["addContext", "plan", "pro"]]);
});

test("uses the widget already on the page instead of loading a second one", async () => {
  const { scripts, calls, install } = page();
  install();
  const hay = await load();
  await hay.init(config);
  hay.addContext("plan", "pro");

  assert.equal(scripts.length, 0);
  assert.deepEqual(calls, [["addContext", "plan", "pro"]]);
});

test("waits for a script tag that has not run yet", async () => {
  const tag = { addEventListener: (_name, fn) => (tag.onload = fn) };
  const { scripts, calls, install } = page({ existingTag: tag });
  const hay = await load();
  const loaded = hay.init(config);
  hay.addContext("plan", "pro");
  assert.equal(scripts.length, 0);

  install();
  tag.onload();
  await loaded;
  assert.deepEqual(calls, [["addContext", "plan", "pro"]]);
});

test("rejects when widget.js cannot be loaded, and can be tried again", async () => {
  const { scripts } = page();
  const hay = await load();
  const failed = hay.init(config);
  scripts[0].onerror();

  await assert.rejects(
    failed,
    /could not load https:\/\/hay\.example\.com\/v1\/webchat\/widget\.js/,
  );
  hay.init(config);
  assert.equal(scripts.length, 2);
});

test("requires organizationId and baseUrl", async () => {
  page();
  const hay = await load();
  assert.throws(() => hay.init({ ...config, organizationId: "" }), /organizationId is required/);
  assert.throws(() => hay.init({ ...config, baseUrl: "" }), /baseUrl is required/);
});

test("does nothing on the server", async () => {
  const hay = await load();
  await hay.init(config);
  hay.addContext("plan", "pro");
  assert.equal(hay.highlight("#cart"), false);
});

// The widget's types (webchat/src/types/index.ts) are the source of truth. An
// option or method added there must be added here, or listed below as internal.
test("the types match the widget's", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const members = (source, start) => {
    const from = source.indexOf(start);
    assert.notEqual(from, -1, `${start} not found`);
    const indent = /^ */.exec(source.slice(source.lastIndexOf("\n", from) + 1))[0];
    const body = source.slice(from, source.indexOf(`\n${indent}}`, from));
    const member = new RegExp(`^${indent}  (\\w+)\\??[:(]`, "gm");
    return [...body.matchAll(member)].map((match) => match[1]).sort();
  };
  const widget = read("../../../webchat/src/types/index.ts");
  const sdk = read("../src/types.ts");

  // Set by the dashboard's preview or filled in from the dashboard settings.
  const internalOptions = [
    "agentAvatarPreset",
    "agentAvatarUrl",
    "agentName",
    "launcherIcon",
    "launcherIconStyle",
    "launcherIconUrl",
    "preview",
  ];
  assert.deepEqual(
    members(sdk, "export interface HayChatConfig {"),
    members(widget, "export interface HayChatConfig {").filter((o) => !internalOptions.includes(o)),
  );
  // `config` is set by init; `tools` is the script tag's queue, which init replaces.
  assert.deepEqual(
    members(sdk, "export interface HayChatApi {"),
    members(widget, "HayChat?: {").filter((m) => !["config", "tools"].includes(m)),
  );
  for (const name of ["CustomerIdentity", "EmbeddedOptions", "PageTool"]) {
    const start = `export interface ${name} {`;
    assert.deepEqual(members(sdk, start), members(widget, start));
  }
});
