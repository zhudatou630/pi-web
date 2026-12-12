import assert from "node:assert/strict";
import test from "node:test";
import { computeFlyoutStyle } from "./menu-flyout.ts";

test("places a flyout to the right of the menu when space allows", () => {
  const style = computeFlyoutStyle({
    panel: { top: 200, right: 220, bottom: 360, left: 20, width: 200 },
    row: { top: 240, right: 216, bottom: 266, left: 24, width: 192 },
    viewportWidth: 1000,
    viewportHeight: 800,
    estimatedWidth: 150,
    estimatedHeight: 120,
    topOffset: 18,
  });

  assert.equal(style.position, "fixed");
  assert.equal(style.left, 224);
  assert.equal(style.right, undefined);
  assert.equal(style.top, 218);
  assert.equal(style.bottom, undefined);
});

test("flips left for a right-aligned menu and clamps maxWidth to available space", () => {
  const style = computeFlyoutStyle({
    panel: { top: 500, right: 980, bottom: 600, left: 800, width: 180 },
    row: { top: 510, right: 976, bottom: 536, left: 804, width: 172 },
    viewportWidth: 1000,
    viewportHeight: 800,
    estimatedWidth: 160,
    estimatedHeight: 100,
  });

  assert.equal(style.left, undefined);
  assert.equal(style.right, 204);
  assert.equal(style.maxWidth, 788);
  assert.equal(style.top, 506);
});

test("a panned flyout chooses its side in visible space, but positions against the layout viewport", () => {
  const style = computeFlyoutStyle({
    panel: { top: 300, right: 820, bottom: 540, left: 620, width: 200 },
    row: { top: 480, right: 816, bottom: 506, left: 624, width: 192 },
    viewportWidth: 1200, viewportHeight: 900,
    visible: { offsetLeft: 400, offsetTop: 240, width: 480, height: 300 },
  });
  assert.equal(style.right, 584);
  assert.equal(style.maxWidth, 208);
  assert.equal(style.bottom, 390);
});

test("aligns from the row bottom when opening downward would clip the viewport", () => {
  const style = computeFlyoutStyle({
    panel: { top: 620, right: 220, bottom: 760, left: 20, width: 200 },
    row: { top: 720, right: 216, bottom: 746, left: 24, width: 192 },
    viewportWidth: 1000,
    viewportHeight: 800,
    estimatedWidth: 150,
    estimatedHeight: 160,
  });

  assert.equal(style.top, undefined);
  assert.equal(style.bottom, 50);
});
