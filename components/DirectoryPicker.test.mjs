import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import ReactDOM from "react-dom";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

const { DirectoryPicker } = await jitiJsx.import("@/components/DirectoryPicker.tsx");
const flush = () => new Promise(setImmediate);
const browse = (path, extra) => Response.json({ path, ...extra });
function* nodes(node) {
  if (Array.isArray(node)) for (const child of node) yield* nodes(child);
  else if (React.isValidElement(node)) { yield node; yield* nodes(node.props.children); }
}

function picker(t, fetchBrowse, initialPath = "/old") {
  for (const name of ["useState", "useRef", "useEffect", "useCallback"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  t.mock.method(ReactDOM, "createPortal", (children) => children);
  globalThis.document = { body: {} };
  t.after(() => { delete globalThis.document; });
  t.mock.method(globalThis, "fetch", (url) => fetchBrowse(new URL(url, "http://test").searchParams.get("path")));
  const selected = [];
  const view = hooks.renderHook(DirectoryPicker, { initialPath, onCancel() {}, onSelect: (path) => selected.push(path) });
  t.after(view.unmount);
  const find = (predicate) => [...nodes(view.result)].find(predicate);
  const byLabel = (label) => find((node) => node.props.children === label).props;
  const input = () => find((node) => node.type === "input").props;
  const select = () => byLabel("directoryPicker.selectThisFolder");
  const edit = (value) => { input().onChange({ target: { value } }); view.flush(); };
  const settled = async () => { await flush(); view.flush(); };
  return { selected, input, select, edit, settled, find, byLabel };
}

test("Select browses typed input and chooses the canonical folder", async (t) => {
  const p = picker(t, (path) => path === "/old" ? browse(path) : (assert.equal(path, "/alias/../link/"), browse("/real")));
  await p.settled();
  p.edit("/alias/../link/");
  p.select().onClick();
  await p.settled();
  assert.deepEqual(p.selected, ["/real"]);
  assert.equal(p.input().value, "/real");
});

for (const outcome of ["refused", "superseded", "cancelled"]) {
  test(`${outcome} Select never chooses a stale folder`, async (t) => {
    const old = Promise.withResolvers();
    const p = picker(t, (path) => path === "/typed" ? old.promise : browse(path));
    await p.settled();
    p.edit("/typed");
    p.select().onClick();
    if (outcome === "cancelled") p.byLabel("i18n.cancel").onClick();
    if (outcome === "superseded") {
      p.edit("/new");
      p.find((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
    }
    old.resolve(outcome === "refused" ? Response.json({ error: "missing" }, { status: 404 }) : browse("/late"));
    await p.settled();
    assert.deepEqual(p.selected, []);
    assert.equal(p.input().value, outcome === "superseded" ? "/new" : "/typed");
    if (outcome === "refused") assert.ok(p.byLabel("missing"));
  });
}

test("typing during the opening browse preserves input and still populates the listing", async (t) => {
  const listing = Promise.withResolvers();
  const p = picker(t, () => listing.promise);
  p.edit("/typed");
  listing.resolve(browse("/opened", { parentPath: "/", directories: [{ name: "subdir", path: "/opened/subdir" }] }));
  await p.settled();
  assert.equal(p.input().value, "/typed");
  assert.equal(p.select().disabled, false);
  assert.ok(p.find((node) => node.props.title === "/opened/subdir"));
  assert.equal(p.find((node) => node.props.title === "directoryPicker.goToParent").props.disabled, false);
});

for (const refusal of [false, true]) {
  test(`editing during Select fences a late ${refusal ? "error" : "success"}`, async (t) => {
    const old = Promise.withResolvers(), next = Promise.withResolvers();
    const p = picker(t, (path) => path === "/old" ? browse(path) : path === "/new-choice" ? next.promise : old.promise);
    await p.settled();
    p.edit("/old-choice");
    p.select().onClick();
    p.edit("/new-choice");
    assert.equal(p.select().disabled, false);
    p.select().onClick();
    old.resolve(refusal ? Response.json({ error: "old path failed" }, { status: 404 }) : browse("/late"));
    await p.settled();
    assert.deepEqual(p.selected, []);
    assert.equal(p.input().value, "/new-choice");
    assert.equal(p.select().disabled, true);
    assert.equal(p.find((node) => node.props.children === "old path failed"), undefined);
    next.resolve(browse("/new-choice-realpath"));
    await p.settled();
    assert.deepEqual(p.selected, ["/new-choice-realpath"]);
  });
}
