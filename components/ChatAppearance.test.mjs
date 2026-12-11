import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

const chatWindow = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const chatInput = await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const globals = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const {
  clampChatContentWidth,
  clampChatContentFontSize,
  computeDraggedChatContentWidth,
  getEffectiveMaxChatContentWidth,
  snapChatContentWidth,
  useChatAppearance,
} = await jitiJsx.import("@/hooks/useChatAppearance.ts");
const { ChatWidthResizeHandles } = await jitiJsx.import("@/components/ChatWidthResizeHandles.tsx");
const { isPanelResizing, PANEL_RESIZE_END_EVENT } = await jitiJsx.import("@/lib/panel-layout.ts");

const widthVariable = /var\(--chat-content-max-width, 820px\)/g;

test("chat content keeps the existing 820px default behind one shared variable", () => {
  assert.equal((chatWindow.match(widthVariable) ?? []).length, 2);
  assert.equal((chatInput.match(widthVariable) ?? []).length, 1);
  assert.match(globals, /--chat-content-max-width: 820px;/);
  assert.doesNotMatch(chatWindow, /max-w-\[820px\]|maxWidth: 820/);
  assert.doesNotMatch(chatInput, /maxWidth: 820/);
});

test("chat width validation preserves the default and supported range", () => {
  assert.equal(clampChatContentWidth(undefined), 820);
  assert.equal(clampChatContentWidth("invalid"), 820);
  assert.equal(clampChatContentWidth(600), 680);
  assert.equal(clampChatContentWidth(1104), 1104);
  assert.equal(clampChatContentWidth(700), 700);
  assert.equal(clampChatContentWidth(2400), 1200);
});

test("chat font size preserves the default and bounds stored or supplied values", () => {
  for (const value of [undefined, null, "invalid", Infinity, NaN]) {
    assert.equal(clampChatContentFontSize(value), 14);
  }
  assert.equal(clampChatContentFontSize(8), 13);
  assert.equal(clampChatContentFontSize("16"), 16);
  assert.equal(clampChatContentFontSize(15.7), 16);
  assert.equal(clampChatContentFontSize(30), 18);
});

test("chat width snapping anchors near the 820px default and respects narrower containers", () => {
  assert.deepEqual(snapChatContentWidth(808), { width: 820, snappedToDefault: true });
  assert.deepEqual(snapChatContentWidth(832), { width: 820, snappedToDefault: true });
  assert.deepEqual(snapChatContentWidth(807), { width: 807, snappedToDefault: false });
  assert.deepEqual(snapChatContentWidth(833), { width: 833, snappedToDefault: false });
  assert.deepEqual(snapChatContentWidth(815, 760), { width: 760, snappedToDefault: false });
  assert.deepEqual(snapChatContentWidth(820, Number.NaN), { width: 820, snappedToDefault: true });
});

test("composer edge drag scales symmetrically, snaps to default, and avoids narrow-pane dead zones", () => {
  assert.equal(getEffectiveMaxChatContentWidth(null), 1200);
  assert.equal(getEffectiveMaxChatContentWidth(940.8), 940);
  assert.equal(getEffectiveMaxChatContentWidth(500), 680);

  // Centered column doubles pointer delta so the dragged edge stays under the cursor.
  assert.deepEqual(computeDraggedChatContentWidth(820, 40, "right", 1400), { width: 900, snappedToDefault: false });
  assert.deepEqual(computeDraggedChatContentWidth(820, -40, "left", 1400), { width: 900, snappedToDefault: false });
  assert.deepEqual(computeDraggedChatContentWidth(900, -38, "right", 1400), { width: 820, snappedToDefault: true });
  assert.deepEqual(computeDraggedChatContentWidth(900, 38, "left", 1400), { width: 820, snappedToDefault: true });

  // When a stored width exceeds the current container, dragging inward shrinks immediately.
  assert.deepEqual(computeDraggedChatContentWidth(1100, -25, "right", 900), { width: 850, snappedToDefault: false });
  assert.deepEqual(computeDraggedChatContentWidth(1100, 50, "right", 900), { width: 900, snappedToDefault: false });
  assert.deepEqual(computeDraggedChatContentWidth(700, -100, "right", 900), { width: 680, snappedToDefault: false });
});

function* walkElements(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* walkElements(child);
  } else if (React.isValidElement(node)) {
    yield node;
    yield* walkElements(node.props.children);
  }
}

function mountHandles(t, { containerClientWidth = 1432, padding = 16, renderedWidth, initialStoredWidth = 820 } = {}) {
  for (const name of ["useRef", "useState", "useEffect", "useLayoutEffect", "useMemo", "useCallback"]) {
    t.mock.method(React, name, hooks[name]);
  }
  t.mock.method(React, "useSyncExternalStore", (_sub, read) => read());
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevResizeObserver = globalThis.ResizeObserver;

  const storage = new Map([["pi-chat-content-width", String(initialStoredWidth)]]);
  const storageWrites = [];
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); storageWrites.push([key, String(value)]); },
    removeItem: (key) => { storage.delete(key); },
  };

  const cssVars = new Map([["--chat-content-max-width", `${initialStoredWidth}px`]]);
  const docTarget = new EventTarget();
  const winTarget = new EventTarget();
  let winListeners = 0;
  let docListeners = 0;
  const origWinAdd = winTarget.addEventListener.bind(winTarget);
  const origWinRemove = winTarget.removeEventListener.bind(winTarget);
  const origDocAdd = docTarget.addEventListener.bind(docTarget);
  const origDocRemove = docTarget.removeEventListener.bind(docTarget);
  winTarget.addEventListener = (...args) => { winListeners += 1; return origWinAdd(...args); };
  winTarget.removeEventListener = (...args) => { winListeners -= 1; return origWinRemove(...args); };
  docTarget.addEventListener = (...args) => { docListeners += 1; return origDocAdd(...args); };
  docTarget.removeEventListener = (...args) => { docListeners -= 1; return origDocRemove(...args); };

  const frames = new Map();
  let frameId = 0;
  const timers = new Map();
  let timerId = 0;
  let resizeEndEvents = 0;
  origWinAdd(PANEL_RESIZE_END_EVENT, () => { resizeEndEvents += 1; });

  const document = Object.assign(docTarget, {
    visibilityState: "visible",
    body: { style: { cursor: "", userSelect: "" } },
    documentElement: {
      dataset: {},
      style: {
        setProperty: (name, value) => cssVars.set(name, value),
        getPropertyValue: (name) => cssVars.get(name) ?? "",
      },
    },
  });
  const window = Object.assign(winTarget, {
    localStorage,
    getComputedStyle: () => ({ paddingLeft: `${padding}px`, paddingRight: `${padding}px` }),
    requestAnimationFrame: (fn) => { const id = ++frameId; frames.set(id, fn); return id; },
    cancelAnimationFrame: (id) => { frames.delete(id); },
    setTimeout: (fn) => { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  });

  const observers = [];
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  Object.assign(globalThis, { window, document, localStorage, ResizeObserver: FakeResizeObserver });

  // Reset the module-level appearance singleton so every test is isolated regardless of run order.
  const seed = hooks.renderHook(() => useChatAppearance());
  seed.result.setWidth(initialStoredWidth);
  seed.unmount();
  storageWrites.length = 0;

  const container = { clientWidth: containerClientWidth };
  const composer = {
    getBoundingClientRect: () => ({
      width: renderedWidth ?? Math.min(container.clientWidth - padding * 2, Number(storage.get("pi-chat-content-width")) || 820),
    }),
  };
  const containerRef = { current: container };
  const composerRef = { current: composer };

  const ChatWidthResizeComponent = ChatWidthResizeHandles.type;
  const view = hooks.renderHook(() => ChatWidthResizeComponent({ containerRef, composerRef }));

  t.after(() => {
    view.unmount();
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      localStorage: prevLocalStorage,
      ResizeObserver: prevResizeObserver,
    });
  });

  const findEl = (pred) => [...walkElements(view.result)].find(pred);
  const pointerTarget = () => {
    const captured = new Set();
    return {
      setPointerCapture: (id) => captured.add(id),
      hasPointerCapture: (id) => captured.has(id),
      releasePointerCapture: (id) => captured.delete(id),
      captured,
    };
  };
  const makePointerEvent = (overrides = {}) => {
    let prevented = false;
    let stopped = false;
    return {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: 1,
      clientX: 500,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      get prevented() { return prevented; },
      get stopped() { return stopped; },
      ...overrides,
    };
  };

  return {
    view,
    container,
    storage,
    storageWrites,
    cssVars,
    window,
    document,
    frames,
    timers,
    observers,
    get winListeners() { return winListeners; },
    get docListeners() { return docListeners; },
    get resizeEndEvents() { return resizeEndEvents; },
    flushFrames() {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, fn] of pending) fn();
      view.flush();
    },
    flushTimers() {
      const pending = [...timers.entries()];
      timers.clear();
      for (const [, fn] of pending) fn();
      view.flush();
    },
    rightHandle: () => findEl((el) => el.props["data-chat-width-handle"] === "right"),
    leftHandle: () => findEl((el) => el.props["data-chat-width-handle"] === "left"),
    badge: () => findEl((el) => typeof el.props.className === "string" && el.props.className.includes("chat-width-resize-badge")),
    pointerTarget,
    makePointerEvent,
  };
}

test("ChatWidthResizeHandles drags via rAF preview, persists once on release, and cleans up idle listeners", (t) => {
  const ctx = mountHandles(t, { containerClientWidth: 1432, initialStoredWidth: 820 });
  assert.equal(ctx.winListeners, 0);
  assert.equal(ctx.docListeners, 0);

  const right = ctx.rightHandle();
  assert.ok(right);
  const target = ctx.pointerTarget();

  // Pointerdown keeps bubbling so open popovers can dismiss.
  const down = ctx.makePointerEvent({ currentTarget: target, clientX: 500 });
  right.props.onPointerDown(down);
  ctx.view.flush();
  assert.equal(down.prevented, true);
  assert.equal(down.stopped, false);
  assert.equal(isPanelResizing(), true);
  assert.equal(ctx.document.body.style.cursor, "col-resize");
  assert.equal(ctx.document.body.style.userSelect, "none");
  assert.ok(ctx.winListeners > 0);

  // Jitter under 2px does not commit or schedule a preview frame.
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: target, clientX: 501 }));
  assert.equal(ctx.frames.size, 0);

  // Moving 40px right expands a centered column by 80px (820 -> 900) on rAF without writing storage.
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: target, clientX: 540 }));
  assert.equal(ctx.frames.size, 1);
  assert.equal(ctx.storageWrites.length, 0);
  ctx.flushFrames();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "900px");
  assert.equal(ctx.storageWrites.length, 0);
  const badge = ctx.badge();
  assert.ok(badge);
  assert.equal(badge.props["aria-hidden"], "true");
  assert.equal(badge.props.role, undefined);

  // Releasing commits once, restores body/dataset state, emits resize-end, and drops global listeners.
  ctx.rightHandle().props.onPointerUp(ctx.makePointerEvent({ currentTarget: target, clientX: 540 }));
  ctx.view.flush();
  assert.deepEqual(ctx.storageWrites, [["pi-chat-content-width", "900"]]);
  assert.equal(isPanelResizing(), false);
  assert.equal(ctx.document.body.style.cursor, "");
  assert.equal(ctx.document.body.style.userSelect, "");
  assert.equal(ctx.resizeEndEvents, 1);
  assert.equal(ctx.winListeners, 0);
  assert.equal(ctx.docListeners, 0);
  assert.equal(ctx.badge(), undefined);
});

test("ChatWidthResizeHandles rolls back on Escape, pointercancel, and mid-drag unmount, and ignores keys while dragging", (t) => {
  const ctx = mountHandles(t, { containerClientWidth: 1432, initialStoredWidth: 820 });

  // 1. Escape cancels and blocks keyboard resize mid-drag.
  const target1 = ctx.pointerTarget();
  ctx.rightHandle().props.onPointerDown(ctx.makePointerEvent({ currentTarget: target1, clientX: 500 }));
  ctx.view.flush();
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: target1, clientX: 550 }));
  ctx.flushFrames();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "920px");

  // Keyboard and double-click are ignored during active drag.
  let keyPrevented = false;
  ctx.rightHandle().props.onKeyDown({ key: "Home", shiftKey: false, preventDefault() { keyPrevented = true; } });
  ctx.rightHandle().props.onDoubleClick();
  assert.equal(keyPrevented, false);
  assert.equal(ctx.storageWrites.length, 0);

  const esc = new Event("keydown", { cancelable: true });
  Object.defineProperty(esc, "key", { value: "Escape" });
  let escStopped = false;
  esc.stopPropagation = () => { escStopped = true; };
  ctx.window.dispatchEvent(esc);
  ctx.view.flush();
  assert.equal(esc.defaultPrevented, true);
  assert.equal(escStopped, true);
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "820px");
  assert.equal(ctx.storageWrites.length, 0);
  assert.equal(isPanelResizing(), false);

  // 2. pointercancel rolls back instead of persisting.
  const target2 = ctx.pointerTarget();
  ctx.rightHandle().props.onPointerDown(ctx.makePointerEvent({ currentTarget: target2, clientX: 500 }));
  ctx.view.flush();
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: target2, clientX: 560 }));
  ctx.flushFrames();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "940px");
  ctx.rightHandle().props.onPointerCancel(ctx.makePointerEvent({ currentTarget: target2, clientX: 560 }));
  ctx.view.flush();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "820px");
  assert.equal(ctx.storageWrites.length, 0);

  // 3. Unmount mid-drag cleans up body styles, pending rAF, and rolls back preview width.
  const target3 = ctx.pointerTarget();
  ctx.rightHandle().props.onPointerDown(ctx.makePointerEvent({ currentTarget: target3, clientX: 500 }));
  ctx.view.flush();
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: target3, clientX: 580 }));
  ctx.flushFrames();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "980px");
  ctx.view.unmount();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "820px");
  assert.equal(isPanelResizing(), false);
  assert.equal(ctx.document.body.style.cursor, "");
  assert.equal(ctx.frames.size, 0);
});

test("ChatWidthResizeHandles preserves wider stored width in narrow panes, clamps ARIA, and hides under 700px", (t) => {
  const ctx = mountHandles(t, { containerClientWidth: 932, initialStoredWidth: 1100 });

  // Dragging outward against the narrow ceiling keeps the global CSS var and stored 1100px intact even mid-drag.
  const narrowTarget = ctx.pointerTarget();
  ctx.rightHandle().props.onPointerDown(ctx.makePointerEvent({ currentTarget: narrowTarget, clientX: 500 }));
  ctx.view.flush();
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: narrowTarget, clientX: 540 }));
  ctx.flushFrames();
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "1100px");
  ctx.rightHandle().props.onPointerUp(ctx.makePointerEvent({ currentTarget: narrowTarget, clientX: 540 }));
  ctx.view.flush();
  assert.equal(ctx.storageWrites.length, 0);
  assert.equal(ctx.cssVars.get("--chat-content-max-width"), "1100px");

  // Pressing ArrowRight or End while stored width > effectiveMax also does not overwrite 1100px.
  ctx.rightHandle().props.onKeyDown({ key: "ArrowRight", shiftKey: false, preventDefault() {} });
  ctx.rightHandle().props.onKeyDown({ key: "End", shiftKey: false, preventDefault() {} });
  ctx.view.flush();
  assert.equal(ctx.storageWrites.length, 0);

  // Dragging inward shrinks immediately from 900px (no dead zone from 1100 -> 900).
  const inwardTarget = ctx.pointerTarget();
  ctx.rightHandle().props.onPointerDown(ctx.makePointerEvent({ currentTarget: inwardTarget, clientX: 500 }));
  ctx.view.flush();
  ctx.rightHandle().props.onPointerMove(ctx.makePointerEvent({ currentTarget: inwardTarget, clientX: 475 }));
  ctx.flushFrames();
  ctx.rightHandle().props.onPointerUp(ctx.makePointerEvent({ currentTarget: inwardTarget, clientX: 475 }));
  ctx.view.flush();
  assert.deepEqual(ctx.storageWrites, [["pi-chat-content-width", "850"]]);

  // Keyboard stepping (+20 / Shift +40 / Home / Enter) and transient badge expiry.
  ctx.rightHandle().props.onKeyDown({ key: "ArrowRight", shiftKey: true, preventDefault() {} });
  ctx.view.flush();
  assert.equal(ctx.storage.get("pi-chat-content-width"), "890");
  ctx.rightHandle().props.onKeyDown({ key: "Home", shiftKey: false, preventDefault() {} });
  ctx.view.flush();
  assert.equal(ctx.storage.get("pi-chat-content-width"), "680");

  // In a 760px pane, Enter resets stored width to 820 while keeping aria-valuenow <= aria-valuemax.
  ctx.container.clientWidth = 792;
  ctx.observers[0].cb();
  ctx.view.flush();
  ctx.rightHandle().props.onKeyDown({ key: "Enter", shiftKey: false, preventDefault() {} });
  ctx.view.flush();
  assert.equal(ctx.storage.get("pi-chat-content-width"), "820");
  assert.equal(ctx.rightHandle().props["aria-valuemax"], 760);
  assert.equal(ctx.rightHandle().props["aria-valuenow"], 760);
  assert.ok(ctx.badge());
  ctx.flushTimers();
  assert.equal(ctx.badge(), undefined);

  // Under 700px available width, handles unmount cleanly.
  ctx.container.clientWidth = 712;
  ctx.observers[0].cb();
  ctx.view.flush();
  assert.equal(ctx.rightHandle(), undefined);
  assert.equal(ctx.leftHandle(), undefined);
});
