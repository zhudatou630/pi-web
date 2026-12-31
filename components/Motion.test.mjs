import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const root = new URL("..", import.meta.url).pathname;
const walk = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
const files = [...walk("app"), ...walk("components"), ...walk("hooks")]
  .filter((f) => /\.(css|tsx|ts)$/.test(f) && !/\.test\./.test(f));

// Durations a declaration may still spell out: 0 (reduced motion, instant steps).
const isZero = (t) => parseFloat(t) === 0 || t === "0.001ms";

// Literal durations of transition/animation declarations (not delays, not infinite loops).
export function literalDurations(source) {
  const found = [];
  const decl = /\b(transition|animation)(-duration|-delay)?\s*:\s*["'`]?([^;"'`{}\n]+)/g;
  for (const line of source.split("\n")) {
    for (const [, , suffix, value] of line.matchAll(decl)) {
      if (suffix === "-delay") continue;
      for (const item of value.split(/,(?![^(]*\))/)) {
        if (/\binfinite\b/.test(item)) continue;
        // A token (or a calc over one) fills the duration slot; later times are delays.
        const times = item
          .replace(/(?:var|calc)\((?:[^()]|\([^()]*\))*motion(?:[^()]|\([^()]*\))*\)/g, "0s")
          .replace(/\([^)]*\)/g, "")
          .match(/(?<![\w.-])\d*\.?\d+m?s\b/g) ?? [];
        const duration = suffix === "-duration" ? times : times.slice(0, 1);
        found.push(...duration.filter((t) => !isZero(t)));
      }
    }
  }
  return found;
}

test("transition and animation durations use the motion tokens", () => {
  const offenders = files.flatMap((file) =>
    literalDurations(readFileSync(join(root, file), "utf8")).map((t) => `${file}: ${t}`));
  assert.deepEqual(offenders, [], "use var(--motion-fast) or var(--motion-base)");
});

test("one curve: no literal easing outside loops, no transition: all", () => {
  const offenders = files.flatMap((file) =>
    [...readFileSync(join(root, file), "utf8").matchAll(/\b(?:transition|animation)(?:-timing-function)?\s*:\s*["'`]?([^;"'`{}\n]+)/g)]
      .flatMap(([, value]) => value.replaceAll("var(--ease-out)", "").split(/,(?![^(]*\))/))
      // Scroll-driven animations run on `linear`.
      .filter((item) => !/\binfinite\b/.test(item) && /(?<![\w-])(?:all|ease(?:-in|-out|-in-out)?|cubic-bezier)(?![\w-])/.test(item))
      .map((item) => `${file}: ${item.trim()}`));
  assert.deepEqual(offenders, []);
});

test("nothing scales: no keyframes use scale()", () => {
  const offenders = files.flatMap((file) =>
    [...readFileSync(join(root, file), "utf8").matchAll(/@keyframes\s+([\w-]+)\s*\{(?:[^{}]*\{[^{}]*\})*/g)]
      .filter(([block]) => /\bscale\(/.test(block))
      .map(([, name]) => `${file}: ${name}`));
  assert.deepEqual(offenders, [], "docs/design.md, Motion");
});

test("reduced motion stops running indicators without hiding them", async (t) => {
  const browser = await chromium.launch().catch(() => null);
  if (!browser) return t.skip("Chromium unavailable");
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  await page.setContent(`
    <span class="spinner">…</span>
    <span class="agents-badge" data-state="running" data-breathing>1</span>
    <span class="session-status-dot" data-status="running"></span>
    <span class="chat-tab-hidden-status" data-status="running"></span>
    <div class="image-pending-cells"><span></span></div>
    <div class="routine-run-icon is-running"></div>`);
  for (const file of ["globals.css", "routines.css"]) await page.addStyleTag({ path: join(root, "app", file) });
  const running = () => page.evaluate(() => document.getAnimations().filter(a => a.effect.getTiming().iterations === Infinity).length);
  assert.equal(await running(), 6);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await running(), 0);
  assert.equal(await page.locator("span, .routine-run-icon").evaluateAll(nodes => nodes.every(node =>
    node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))), true);
});

test("the motion parser tells durations from delays and loops", () => {
  assert.deepEqual(literalDurations("transition: color 0.12s ease, opacity var(--motion-fast) 60ms;"), ["0.12s"]);
  assert.deepEqual(literalDurations("animation: spin 0.8s linear infinite;"), []);
  assert.deepEqual(literalDurations('transition: "width 120ms ease"'), ["120ms"]);
  assert.deepEqual(literalDurations("transition-delay: 0.3s;"), []);
  assert.deepEqual(literalDurations("animation-duration: 0.001ms !important;"), []);
  assert.deepEqual(literalDurations("transition-duration: var(--motion-base);"), []);
});
