import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import React from "react";
import { jitiJsx } from "./__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import { isImeComposing } from "./ime.ts";

const css = registerHooks({ load: (url, context, next) => url.endsWith(".module.css")
  ? { shortCircuit: true, format: "module", source: "export default {};" } : next(url, context) });
const { ExtensionDialog, ExtensionCustomPanel } = await jitiJsx.import("@/components/ChatWindow.tsx");
css.deregister();

test("IME guards handle native, React and legacy keyboard events", () => {
  for (const event of [{ isComposing: true }, { keyCode: 229 }, { nativeEvent: { isComposing: true } }, { nativeEvent: {}, keyCode: 229 }]) {
    assert.equal(isImeComposing(event), true);
  }
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } }), false);
});

function* keyHandlers(node) {
  if (Array.isArray(node)) for (const child of node) yield* keyHandlers(child);
  else if (node?.props) {
    if (node.props.onKeyDown) yield node.props.onKeyDown;
    yield* keyHandlers(node.props.children);
  }
}

for (const method of ["select", "input", "editor", "custom"]) {
  test(`extension ${method} surface ignores legacy IME confirmation`, (t) => {
    for (const name of ["useState", "useRef", "useEffect", "useCallback"]) t.mock.method(React, name, hooks[name]);
    t.mock.method(React, "useContext", () => ({ t: (key) => key }));
    t.mock.method(React, "useSyncExternalStore", (_sub, _read, server) => server());
    const act = t.mock.fn();
    const view = hooks.renderHook(method === "custom" ? ExtensionCustomPanel : ExtensionDialog, {
      request: { id: "dialog", method, title: "Extension", options: ["Choose"], lines: [] },
      onRespond: act, onInput: act, onCollapsedChange() {},
    });
    t.after(view.unmount);
    const handlers = [...keyHandlers(view.result)];
    assert.equal(handlers.length, method === "select" ? 3 : method === "custom" ? 1 : 2);
    for (const handle of handlers) for (const key of ["Enter", "Escape", "ArrowDown", " "]) {
      handle({ key, ctrlKey: true, nativeEvent: { isComposing: false, keyCode: 229 }, preventDefault: act, stopPropagation: act });
    }
    assert.equal(act.mock.callCount(), 0);
  });
}

test("plugin installation and skill search ignore composition and duplicate searches", async () => {
  const plugin = await readFile(new URL("../components/PluginsConfig.tsx", import.meta.url), "utf8");
  const skill = await readFile(new URL("../components/SkillsConfig.tsx", import.meta.url), "utf8");
  assert.match(plugin, /if \(isImeComposing\(e\)\) return;\s*if \(e.key === "Enter" && source.trim\(\) && !busy\)/);
  assert.match(skill, /if \(isImeComposing\(e\)\) return;\s*if \(e.key === "Enter" && !searching\)/);
  assert.match(skill, /if \(!q.trim\(\) \|\| searchInFlight.current\) return;/);
  assert.match(skill, /finally \{\s*searchInFlight.current = false;/);
});
