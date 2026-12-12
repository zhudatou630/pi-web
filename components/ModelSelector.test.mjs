import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

const { ModelSelector } = await jitiJsx.import("@/components/ModelSelector.tsx");
function* nodes(node) {
  if (Array.isArray(node)) for (const child of node) yield* nodes(child);
  else if (React.isValidElement(node)) {
    if (typeof node.type === "function") yield* nodes(node.type(node.props));
    else { yield node; yield* nodes(node.props.children); }
  }
}

function picker(t, props, { fine = false } = {}) {
  for (const name of ["useRef", "useState", "useEffect", "useLayoutEffect", "useMemo", "useCallback"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useId", () => "picker");
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  const rect = (top, height = 26) => ({
    getBoundingClientRect: () => ({ top, bottom: top + height, left: 10, right: 210, width: 200 }),
    focus() {}, scrollIntoView() {},
  });
  const window = Object.assign(new EventTarget(), { innerHeight: 800, innerWidth: 1200, matchMedia: () => ({ matches: fine }) });
  const frames = new Map();
  let frame = 0;
  Object.assign(globalThis, {
    window, document: Object.assign(new EventTarget(), {
      documentElement: { clientWidth: 1200, clientHeight: 800 }, getElementById: () => rect(300),
    }),
    requestAnimationFrame: (fn) => { frames.set(++frame, fn); return frame; },
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  const view = hooks.renderHook(() => {
    const tree = ModelSelector.type(props);
    for (const node of nodes(tree)) {
      if (node.props.role === "combobox") node.props.ref.current = rect(600, 34);
      if (node.props.className === "menu-surface is-scrolling") node.props.ref.current = rect(200);
    }
    return tree;
  });
  t.after(() => {
    view.unmount();
    for (const key of ["window", "document", "requestAnimationFrame", "cancelAnimationFrame"]) delete globalThis[key];
  });
  const find = (predicate) => [...nodes(view.result)].filter(predicate);
  const button = () => find((node) => node.props.role === "combobox")[0].props;
  const act = (fn) => { fn(); view.flush(); };
  const options = () => find((node) => node.props.role === "option");
  return {
    click: () => act(() => button().onClick()),
    key: (key) => act(() => button().onKeyDown({ key, preventDefault() {}, stopPropagation() {} })),
    find, act, options,
    groups: () => find((node) => node.props.className === "menu-surface-group"),
    label: () => button().children[1].props.children,
    level: () => button().children[2]?.props.children,
    resizeViewport: (innerWidth, innerHeight) => act(() => {
      Object.assign(window, { innerWidth, innerHeight });
      window.dispatchEvent(new Event("resize"));
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback();
    }),
    active: () => options().find((node) => node.props.id === button()["aria-activedescendant"]),
    html: () => renderToStaticMarkup(view.result),
  };
}

test("custom definitions follow file order even in a scope; built-in models keep name order", (t) => {
  const options = [
    { provider: "custom", modelId: "second", name: "A", modelOrder: 1 },
    { provider: "built-in", modelId: "z", name: "Z" },
    { provider: "custom", modelId: "first", name: "Z", modelOrder: 0 },
    { provider: "built-in", modelId: "a", name: "A" },
  ];
  const state = picker(t, { options, value: options[0], onChange() {} });
  state.key("ArrowDown");
  assert.deepEqual(state.options().map(option => option.props.children[0].props.children), ["A", "Z", "Z", "A"]);
  assert.equal(state.groups().length, 2, "file order must never split a provider");
});

test("provider display names label groups without changing provider ids", (t) => {
  const chosen = [];
  const state = picker(t, {
    options: [{ provider: "acme", modelId: "one", name: "One" }, { provider: "other", modelId: "two", name: "Two" }],
    providerNames: { acme: "Acme Gateway" },
    onChange: (...args) => chosen.push(args),
  });
  state.key("ArrowDown");
  assert.match(state.html(), /title="acme">Acme Gateway/);
  assert.doesNotMatch(state.html(), /<input/, "the list is the enabledModels scope: no search, no All");
  state.key("Home");
  state.key("Enter");
  assert.deepEqual(chosen, [["acme", "one"]]);
});

for (const clear of [false, true]) {
  test(`interleaved providers sort by provider then name; display and keyboard order agree with ArrowDown, Home and End (clear=${clear})`, (t) => {
    const options = [
      { provider: "b", modelId: "b1", name: "B1" },
      { provider: "a", modelId: "a3", name: "A3" },
      { provider: "a", modelId: "a1", name: "A1" },
      { provider: "a", modelId: "a2", name: "A2" },
    ];
    const chosen = [];
    const state = picker(t, { options, value: options[2], onChange: (...args) => chosen.push(args), ...(clear ? { onClear() {}, emptyLabel: "Default" } : {}) });
    state.key("ArrowDown"); // Open at A1.
    const labels = state.options().map((option) => option.props.children[0].props.children);
    assert.deepEqual(labels, [...(clear ? ["Default"] : []), "A1", "A2", "A3", "B1"]);
    assert.equal(state.active().props.children[0].props.children, "A1");
    const keys = state.groups().map((group) => group.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(state.groups().length, 2); // One header per provider.
    const html = state.html();
    assert.ok(html.indexOf('title="A1"') < html.indexOf('title="A2"'));
    assert.ok(html.indexOf('title="A3"') < html.indexOf('title="B1"'));
    state.key("ArrowDown");
    assert.equal(state.active().props.children[0].props.children, "A2");
    state.key("End");
    assert.equal(state.active().props.children[0].props.children, "B1");
    state.key("Home");
    assert.equal(state.active().props.children[0].props.children, clear ? "Default" : "A1");
    if (clear) state.key("ArrowDown");
    state.key("ArrowDown");
    state.key("Enter");
    assert.deepEqual(chosen, [["a", "a2"]]);
    assert.deepEqual(options.map((option) => option.modelId), ["b1", "a3", "a1", "a2"]); // Input not mutated.
  });
}


const effortModels = [
  { provider: "a", modelId: "think", name: "Alpha" },
  { provider: "a", modelId: "other", name: "Beta" },
  { provider: "a", modelId: "plain", name: "Gamma" },
];
function effortPicker(t, extra = {}, options) {
  const calls = { model: [], level: [] };
  const remembered = { "a:think": "high", "a:other": "low" };
  const state = picker(t, {
    options: effortModels,
    value: effortModels[0],
    onChange: (...args) => calls.model.push(args),
    thinking: {
      levels: (option) => option.modelId === "plain" ? ["off"] : ["low", "medium", "high"],
      levelFor: (option) => remembered[`${option.provider}:${option.modelId}`] ?? null,
      onChange: (...args) => calls.level.push(args),
    },
    ...extra,
  }, options);
  return { state, calls };
}
const text = (node) => typeof node === "string" ? node : Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : "";

test("one trigger names the model and its effort; each row shows the level a pick applies", (t) => {
  const { state } = effortPicker(t);
  assert.equal(state.level(), "High", "the toolbar uses the same display label as the menu");
  const { state: extraState } = effortPicker(t, {
    thinking: {
      levels: () => ["low", "xhigh"],
      levelFor: () => "xhigh",
      onChange() {},
    },
  });
  assert.equal(extraState.level(), "Extra", "mapped effort ids like xhigh show their display label");
  state.click();
  const rows = state.options().map(text);
  assert.deepEqual(rows, ["AlphaHigh", "BetaLow", "Gamma"], "menu rows use the labels; a model without levels shows none");
  assert.equal(state.find((node) => node.props.className === "model-selector-effort" && node.props.onClick).length, 2);
});

test("touch: the level side drills into the effort list; a pick switches model and effort in one step", (t) => {
  const { state, calls } = effortPicker(t);
  state.click();
  const effortSide = state.find((node) => node.props.className === "model-selector-effort" && node.props.onClick);
  state.act(() => effortSide[1].props.onClick({ stopPropagation() {}, nativeEvent: { pointerType: "touch" } }));
  assert.match(text(state.find((node) => node.props.className?.includes("chat-input-menu-back"))), /Beta/);
  assert.deepEqual(state.options().map(text), ["Low", "Medium", "High"]);
  state.act(() => state.options()[2].props.onClick());
  assert.deepEqual(calls.level, [["a", "other", "high"]]);
  assert.deepEqual(calls.model, [], "the model switch carries the effort; no separate model call");
});

test("re-picking the current model's current level does nothing; another level changes it", (t) => {
  const { state, calls } = effortPicker(t);
  state.click();
  const first = () => state.find((node) => node.props.className === "model-selector-effort" && node.props.onClick)[0];
  state.act(() => first().props.onClick({ stopPropagation() {}, nativeEvent: { pointerType: "touch" } }));
  state.act(() => state.options()[2].props.onClick());
  assert.deepEqual(calls.level, []);
  const again = effortPicker(t);
  again.state.click();
  again.state.act(() => again.state.find((node) => node.props.className === "model-selector-effort" && node.props.onClick)[0].props.onClick({ stopPropagation() {}, nativeEvent: { pointerType: "touch" } }));
  again.state.act(() => again.state.options()[0].props.onClick());
  assert.deepEqual(again.calls.level, [["a", "think", "low"]]);
});

test("keyboard: → opens the effort list on the row's level, ↑↓ move, Enter picks, ← returns", (t) => {
  const { state, calls } = effortPicker(t);
  state.key("ArrowDown"); // Opens on Alpha.
  state.key("ArrowDown"); // Beta.
  state.key("ArrowRight");
  assert.equal(text(state.active()), "Low", "starts on the row's level");
  state.key("ArrowLeft");
  assert.equal(text(state.active()), "BetaLow");
  state.key("ArrowRight");
  state.key("ArrowDown");
  state.key("Enter");
  assert.deepEqual(calls.level, [["a", "other", "medium"]]);
});

test("fine pointer: hovering a row opens its effort list beside the menu, level with the row", (t) => {
  const { state, calls } = effortPicker(t, {}, { fine: true });
  state.click();
  state.act(() => state.options()[1].props.onPointerEnter({ nativeEvent: { pointerType: "mouse" } }));
  const flyout = state.find((node) => node.props["aria-label"] === "modelSelector.thinking")[0];
  assert.ok(flyout, "flyout shown");
  assert.equal(flyout.props.style.left, 214);
  assert.equal(flyout.props.style.top, 278, "its first level is level with the row");
  assert.equal(state.options().length, 6, "the model list stays while the flyout shows its levels");
  state.act(() => state.options()[2].props.onPointerEnter({ nativeEvent: { pointerType: "mouse" } }));
  assert.equal(state.find((node) => node.props["aria-label"] === "modelSelector.thinking").length, 0, "a row without levels closes it");
  state.act(() => state.options()[1].props.onClick());
  assert.deepEqual(calls.model, [["a", "other"]], "clicking the row picks the model with its own level");
});

test("Safari pinch zoom: the effort flyout anchors to the layout viewport, not the smaller window", (t) => {
  const { state } = effortPicker(t, {}, { fine: true });
  state.click();
  window.visualViewport = { offsetLeft: 0, offsetTop: 10, width: 540, height: 340 };
  state.resizeViewport(540, 340);
  state.act(() => state.options()[1].props.onPointerEnter({ nativeEvent: { pointerType: "mouse" } }));
  const flyout = state.find((node) => node.props["aria-label"] === "modelSelector.thinking")[0];
  assert.equal(flyout.props.style.bottom, 800 - 326 - 4);
});

test("a hover-opened flyout leaves the arrow keys on the models until → enters it", (t) => {
  const { state } = effortPicker(t, {}, { fine: true });
  state.click();
  state.act(() => state.options()[0].props.onPointerEnter({ nativeEvent: { pointerType: "mouse" } }));
  state.key("ArrowDown");
  assert.equal(text(state.active()), "BetaLow");
  state.key("ArrowRight");
  assert.equal(text(state.active()), "Low");
});

test("touchscreen laptops: a tap drills in even where a mouse is the primary pointer", (t) => {
  const { state, calls } = effortPicker(t, {}, { fine: true });
  state.click();
  state.act(() => state.options()[1].props.onPointerEnter({ nativeEvent: { pointerType: "touch" } }));
  assert.equal(state.find((node) => node.props["aria-label"] === "modelSelector.thinking").length, 0, "a tap opens no flyout");
  const effortSide = state.find((node) => node.props.className === "model-selector-effort" && node.props.onClick)[1];
  let passedThrough = true;
  state.act(() => effortSide.props.onClick({ stopPropagation() { passedThrough = false; }, nativeEvent: { pointerType: "touch" } }));
  assert.equal(passedThrough, false);
  assert.ok(state.find((node) => node.props.className?.includes("chat-input-menu-back")).length, "drilled in");
  assert.deepEqual(calls.model, []);
});

test("a mouse click on effort passes through on a coarse viewport", (t) => {
  const mouseClick = effortPicker(t, {}, { fine: false });
  mouseClick.state.click();
  let stopped = false;
  mouseClick.state.find((node) => node.props.className === "model-selector-effort" && node.props.onClick)[1]
    .props.onClick({ stopPropagation() { stopped = true; }, nativeEvent: { pointerType: "mouse" } });
  assert.equal(stopped, false, "a mouse click passes through to pick the model");
});

test("viewport resize updates open menu placement even when trigger rect stays unchanged", (t) => {
  const { state } = effortPicker(t, {}, { fine: true });
  state.click();
  const before = state.find((node) => node.props.className === "menu-surface is-scrolling")[0].props.style;
  assert.equal(before.maxHeight, 480);
  state.resizeViewport(1200, 500);
  const after = state.find((node) => node.props.className === "menu-surface is-scrolling")[0].props.style;
  assert.equal(after.maxHeight, 300);
  state.resizeViewport(1200, 360);
  const shrunkAgain = state.find((node) => node.props.className === "menu-surface is-scrolling")[0].props.style;
  assert.equal(shrunkAgain.maxHeight, 216);
});

test("a pinch-zoomed page keeps the menu inside the visible part, and a pure pan moves it", (t) => {
  const options = [{ provider: "p", modelId: "a", name: "A" }];
  const state = picker(t, { options, value: options[0], onChange() {} });
  const style = () => state.find((node) => node.props.className === "menu-surface is-scrolling")[0].props.style;
  const place = ({ top, left, maxHeight, maxWidth, transform }) => ({ top, left, maxHeight, maxWidth, transform });
  state.click();
  assert.deepEqual(place(style()), { top: 594, left: 10, maxHeight: 480, maxWidth: 1182, transform: "translateY(-100%)" }, "100%: hangs above the trigger as before");

  // 2x zoom panned right and down: the trigger (x 10..210, y 600..634) is left of the visible part.
  window.visualViewport = { offsetLeft: 400, offsetTop: 350, width: 600, height: 400 };
  state.resizeViewport(1200, 800);
  assert.deepEqual(place(style()), { top: 594, left: 408, maxHeight: 240, maxWidth: 584, transform: "translateY(-100%)" });

  // Same size, only the offsets move; the trigger now lies below the visible part.
  window.visualViewport = { offsetLeft: 0, offsetTop: 0, width: 600, height: 400 };
  state.resizeViewport(1200, 800);
  assert.deepEqual(place(style()), { top: 394, left: 10, maxHeight: 240, maxWidth: 582, transform: "translateY(-100%)" });
});
