import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { jitiJsx } from "../../lib/__fixtures__/test-helpers.mjs";

const { ApiKeyDetail, OAuthDetail } = await jitiJsx.import("@/components/models/AuthDetail.tsx");
const { DEFAULT_LLAMA_ROUTER_URL } = await jitiJsx.import("@/lib/provider-listing.ts");

// Exercise the imported form's handlers and effects, including the refresh rerender.
function authForm() {
  const react = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = [];
  let cursor, tree, provider, dirty, effects;
  const hooks = {
    useContext: () => ({ t: key => key }),
    useCallback: fn => fn,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => { if (!Object.is(value, slots[index])) { slots[index] = value; dirty = true; } }];
    },
    useEffect(run, deps) {
      const previous = slots[cursor];
      slots[cursor++] = deps;
      if (!previous || deps.some((value, i) => value !== previous[i])) effects.push(run);
    },
  };
  function update(next = provider) {
    provider = next;
    do {
      cursor = 0; effects = []; dirty = false;
      const previous = react.H;
      react.H = hooks;
      try { tree = ApiKeyDetail({ provider, onRefresh: () => update({ ...provider, configured: true }), cwd: null }); }
      finally { react.H = previous; }
      effects.forEach(run => run());
    } while (dirty);
  }
  function find(predicate, node = tree) {
    if (!React.isValidElement(node)) return;
    if (predicate(node.props)) return node.props;
    for (const child of React.Children.toArray(node.props.children)) {
      const found = find(predicate, child);
      if (found) return found;
    }
  }
  return {
    update, save: () => find(props => props.variant === "primary").onClick(),
    disconnect: () => find(props => props.children === "i18n.disconnect").onClick(),
    warning: () => find(props => props.tone === "danger" && typeof props.children === "string" && props.children !== "models.keyUnresolved")?.children,
    unresolved: () => find(props => props.description?.props?.children === "models.keyUnresolved")?.description.props.className,
    routerUrl: () => find(props => props.placeholder === DEFAULT_LLAMA_ROUTER_URL)?.value,
  };
}

test("an unresolved key shows an error and disconnects through the API-key route", async (t) => {
  const previous = globalThis.document;
  globalThis.document = {
    body: { append() {} },
    createElement() {
      return Object.assign(new EventTarget(), {
        setAttribute() {}, append() {}, remove() {}, focus() {},
        showModal() { this.returnValue = "ok"; this.dispatchEvent(new Event("close")); },
      });
    },
  };
  t.after(() => { globalThis.document = previous; });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ success: true }));
  const form = authForm();
  form.update({ id: "anthropic", displayName: "Anthropic", configured: false, unresolved: true });
  assert.equal(form.unresolved(), "is-error");
  await form.disconnect();
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init.method, JSON.parse(init.body)]), [["/api/auth/api-key/anthropic", "DELETE", { cwd: null }]]);
});

test("the first llama connection keeps its warning on refresh, but not when changing providers", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => 0);
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, catalog: { completed: false } }));
  const form = authForm();
  const provider = { id: "llama.cpp", displayName: "llama.cpp", configured: false };
  form.update(provider);
  assert.equal(form.routerUrl(), DEFAULT_LLAMA_ROUTER_URL);
  assert.equal(form.warning(), undefined);
  await form.save();
  assert.equal(form.routerUrl(), "");
  assert.equal(form.warning(), "models.llamaCatalogUnavailable");
  form.update({ ...provider, configured: true });
  assert.equal(form.warning(), "models.llamaCatalogUnavailable");
  form.update({ id: "other", displayName: "Other", configured: false });
  assert.equal(form.warning(), undefined);
});

// Drive OAuthDetail's SSE handler with the hook shim and a fake EventSource.
function oauthForm(t) {
  const react = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = [];
  let cursor, tree, effects, dirty;
  const sources = [];
  const hooks = {
    useContext: () => ({ t: (key, params) => (params && Object.keys(params).length ? `${key}:${JSON.stringify(params)}` : key) }),
    useCallback: fn => fn,
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => {
        const next = typeof value === "function" ? value(slots[index]) : value;
        if (!Object.is(next, slots[index])) { slots[index] = next; dirty = true; }
      }];
    },
    useEffect(run, deps) {
      const previous = slots[cursor];
      slots[cursor++] = deps;
      if (!previous || deps.some((value, i) => value !== previous[i])) effects.push(run);
    },
  };
  t.mock.method(globalThis, "setTimeout", () => 0);
  const previousWindow = globalThis.window;
  const previousEventSource = globalThis.EventSource;
  globalThis.window = { open() {} };
  globalThis.EventSource = class { constructor() { sources.push(this); } close() {} };
  t.after(() => { globalThis.window = previousWindow; globalThis.EventSource = previousEventSource; });
  function render() {
    do {
      cursor = 0; effects = []; dirty = false;
      const previous = react.H;
      react.H = hooks;
      try { tree = OAuthDetail({ provider: { id: "google-ai-ultra", name: "Google AI Ultra", loggedIn: false }, onRefresh() {}, cwd: null }); }
      finally { react.H = previous; }
      effects.forEach(run => run());
    } while (dirty);
  }
  const all = (predicate, node = tree, found = []) => {
    if (!React.isValidElement(node)) return found;
    if (predicate(node)) found.push(node);
    for (const child of React.Children.toArray(node.props.children)) all(predicate, child, found);
    return found;
  };
  const text = (node = tree) => typeof node === "string" ? node
    : React.isValidElement(node) ? React.Children.toArray(node.props.children).map(text).join("") : "";
  render();
  return {
    login: () => { all(node => node.props.children === "i18n.login")[0].props.onClick(); render(); },
    send: (data) => { sources.at(-1).onmessage({ data: JSON.stringify(data) }); render(); },
    links: () => all(node => node.type === "a").map(node => [node.props.href, text(node)]),
    input: () => all(node => node.type === "input")[0]?.props,
    submitButton: () => all(node => node.props.children === "i18n.submit")[0]?.props,
    text: () => text(),
  };
}

test("a sign-in notice stays above the paste prompt that reuses the sign-in link", (t) => {
  const form = oauthForm(t);
  form.login();
  form.send({ type: "auth", url: "https://accounts.example/auth", instructions: null, token: "tok" });
  // A sign-in link alone: wait line and link, no paste box.
  assert.equal(form.input(), undefined);
  assert.match(form.text(), /models\.oauthWaitBrowser/);
  form.send({ type: "info", message: "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.", links: [
    { url: "https://ai.google.dev/terms", label: "Unpaid Services terms" },
    { url: "javascript:alert(1)", label: null },
  ] });
  form.send({ type: "prompt_request", message: "Paste it", placeholder: "http://localhost/cb?code=", token: "tok" });
  assert.equal(form.input().placeholder, "http://localhost/cb?code=");
  assert.doesNotMatch(form.text(), /oauthWaitBrowser/);
  assert.match(form.text(), /models\.oauthText\.googleUnpaidTerms.*Paste it/s);
  assert.deepEqual(form.links(), [
    ["https://ai.google.dev/terms", "models.oauthText.googleUnpaidTermsLink"],
    ["https://accounts.example/auth", "models.oauthOpenLoginPage"],
  ]);
  assert.match(form.text(), /javascript:alert\(1\)/, "an unsafe link stays text");
  form.send({ type: "cancelled" });
  assert.doesNotMatch(form.text(), /googleUnpaidTerms/);
});

test("a prompt with its own token is a plain paste step and honors allowEmpty", (t) => {
  const form = oauthForm(t);
  form.login();
  form.send({ type: "prompt_request", message: "GitHub Enterprise URL/domain (blank for github.com)", placeholder: null, allowEmpty: true, token: "p" });
  assert.equal(form.input().placeholder, "models.enterValue");
  assert.deepEqual(form.links(), []);
  assert.match(form.text(), /models\.oauthText\.githubEnterprise/);
  assert.equal(form.submitButton()?.disabled, false, "empty submission is enabled for text prompts");

  form.send({ type: "prompt_request", message: "Paste code", placeholder: null, allowEmpty: false, token: "p2" });
  assert.equal(form.submitButton()?.disabled, true, "empty submission stays disabled for manual_code");
});
