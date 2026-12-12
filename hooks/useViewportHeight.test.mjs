import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { jiti } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "./__fixtures__/react-hook-shim.mjs";

const { shouldUseVisualViewportHeight, useViewportHeight } = await jiti.import("@/hooks/useViewportHeight.ts");

test("uses the visual viewport for a focused editor when the keyboard shrinks it", () => {
  assert.equal(shouldUseVisualViewportHeight({
    hasFocusedEditable: true,
    innerHeight: 844,
    viewportHeight: 510,
    viewportScale: 1,
  }), true);
});

test("does not keep the keyboard height after the visual viewport restores", () => {
  assert.equal(shouldUseVisualViewportHeight({
    hasFocusedEditable: true,
    innerHeight: 844,
    viewportHeight: 844,
    viewportScale: 1,
  }), false);
});

test("restores the dynamic height as soon as the editor loses focus", () => {
  assert.equal(shouldUseVisualViewportHeight({
    hasFocusedEditable: false,
    innerHeight: 844,
    viewportHeight: 510,
    viewportScale: 1,
  }), false);
});

test("does not mistake pinch zoom for an open keyboard", () => {
  assert.equal(shouldUseVisualViewportHeight({
    hasFocusedEditable: true,
    innerHeight: 844,
    viewportHeight: 422,
    viewportScale: 2,
  }), false);
});

test("keeps the dynamic viewport height when the visual viewport is not reduced", () => {
  assert.equal(shouldUseVisualViewportHeight({
    hasFocusedEditable: true,
    innerHeight: 844,
    viewportHeight: 844,
    viewportScale: 1,
  }), false);
});

test("only a zoomed-in page releases the root lock and is left where the browser panned it", (t) => {
  t.mock.method(React, "useEffect", hooks.useEffect);
  const listeners = new EventTarget();
  const viewport = Object.assign(new EventTarget(), { height: 844, scale: 1 });
  const root = { dataset: {}, style: { setProperty() {}, removeProperty() {} } };
  const frames = [];
  const scrolls = [];
  const win = Object.assign(listeners, {
    visualViewport: viewport, innerHeight: 844, scrollX: 0, scrollY: 0,
    requestAnimationFrame: (fn) => frames.push(fn),
    cancelAnimationFrame() {},
    scrollTo: (x, y) => { scrolls.push([x, y]); Object.assign(win, { scrollX: x, scrollY: y }); },
  });
  Object.assign(globalThis, { window: win, document: { documentElement: root, activeElement: null }, HTMLElement: class {} });
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.HTMLElement; });
  const settle = (scale, scrollY) => {
    Object.assign(viewport, { scale });
    win.scrollY = scrollY;
    viewport.dispatchEvent(new Event("resize"));
    while (frames.length) frames.shift()();
  };
  const hook = hooks.renderHook(useViewportHeight);

  settle(1, 120);
  assert.equal(root.dataset.zoomed, undefined, "100% keeps the root lock");
  assert.deepEqual(scrolls, [[0, 0]], "an unzoomed shift is still put back");

  settle(2, 120);
  assert.equal(root.dataset.zoomed, "true");
  assert.equal(win.scrollY, 120, "a zoomed page is never reset");

  settle(0.5, 0);
  assert.equal(root.dataset.zoomed, undefined, "a zoomed-out page has no pan, so it keeps the lock");

  settle(2, 0);
  hook.unmount();
  assert.equal(root.dataset.zoomed, undefined, "unmount leaves no release behind");
});
