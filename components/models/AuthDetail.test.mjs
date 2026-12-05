import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { jitiJsx } from "../../lib/__fixtures__/test-helpers.mjs";

const { ApiKeyDetail } = await jitiJsx.import("@/components/models/AuthDetail.tsx");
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
    unresolved: () => find(props => props.children === "models.keyUnresolved")?.tone,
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
  assert.equal(form.unresolved(), "danger");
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
