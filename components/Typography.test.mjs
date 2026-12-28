import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

// The UI ships exactly two faces, 400 and 600, no italic face, and disables
// font synthesis (see the @font-face rules in app/globals.css). Any other
// weight or a synthesized italic renders differently per machine and smears
// CJK. 600 is for headings only; state uses background/color/border instead.
const root = new URL("..", import.meta.url).pathname;

async function sourceLines() {
  const out = [];
  for (const dir of ["components", "app", "hooks", "lib"]) {
    const entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !/\.(tsx?|css)$/.test(e.name) || e.name.includes(".test.")) continue;
      const file = join(e.parentPath, e.name);
      const lines = (await readFile(file, "utf8")).split("\n");
      let fontFace = false;
      lines.forEach((line, i) => {
        // @font-face descriptors declare what a face covers (e.g. a variable
        // 400 600 range, a real italic); they are not usage.
        if (/^@font-face \{/.test(line)) fontFace = true;
        if (!fontFace) out.push({ where: `${file.slice(root.length)}:${i + 1}`, line, prev: lines.slice(Math.max(0, i - 3), i).join("\n") });
        if (line === "}") fontFace = false;
      });
    }
  }
  return out;
}

const lines = await sourceLines();

test("UI uses only font weights 400 and 600, never as a state toggle", () => {
  const violations = [];
  for (const { where, line } of lines) {
    for (const m of line.matchAll(/font-weight:\s*([^;}"]+)/g)) {
      if (!/^(400|600)(\s*!important)?\s*$/.test(m[1])) violations.push(`${where} font-weight: ${m[1].trim()}`);
    }
    for (const m of line.matchAll(/fontWeight:\s*([^,}\n]+)/g)) {
      if (!/^(400|600)\s*$/.test(m[1])) violations.push(`${where} fontWeight: ${m[1].trim()}`);
    }
    for (const m of line.matchAll(/\bfont-(thin|extralight|light|medium|bold|extrabold|black)\b/g)) {
      violations.push(`${where} ${m[0]}`);
    }
  }
  assert.deepEqual(violations, []);
});

// Per-mode targets (docs/ui.md): equal WCAG ratios read crowded in light and spread in dark,
// so each mode has its own steps, measured on the paper (--bg). The selected row is the darkest
// ground text sits on: every tier stays readable there.
test("text tiers hit each mode's contrast targets", async () => {
  const css = await readFile(join(root, "app/globals.css"), "utf8");
  const block = (selector) => css.match(new RegExp(`^${selector} \\{([\\s\\S]*?)^\\}`, "m"))[1];
  const token = (body, name) => body.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"))[1];
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const targets = {
    ":root": { text: [15, 21], "text-muted": [8.5, 9.2], "text-dim": [5.5, 6] },
    "html\\.dark": { text: [13, 21], "text-muted": [9, 10], "text-dim": [6.2, 7] },
  };
  for (const [selector, tiers] of Object.entries(targets)) {
    const body = block(selector);
    const paper = token(body, "bg");
    const selected = token(body, "bg-selected");
    for (const [name, [min, max]] of Object.entries(tiers)) {
      const value = ratio(token(body, name), paper);
      assert.ok(value >= min && value <= max, `${selector} --${name} ${value.toFixed(2)}`);
      assert.ok(ratio(token(body, name), selected) >= 4.5, `${selector} --${name} on --bg-selected`);
    }
  }
});

// Size scale: 10 badges, 11 metadata, 12 UI body and section headings,
// 13 dense reading content (code, terminal, tables), 14 titles and chat body,
// 16 special (login input, device code), 20 glyphs.
// Chat-relative sizes are calc(<11..14>px + var(--chat-font-size-offset)).
// Markdown's relative em sizes are out of scope.
test("font sizes stay on the shared scale", () => {
  const scale = new Set([10, 11, 12, 13, 14, 16, 20]);
  const violations = [];
  for (const { where, line } of lines) {
    const found = [
      ...[...line.matchAll(/font-size:\s*(?:calc\()?(\d+(?:\.\d+)?)px/g)].map((m) => m[1]),
      ...[...line.matchAll(/fontSize:\s*"?(?:calc\()?(\d+(?:\.\d+)?)(?:px)?[",}\s+]/g)].map((m) => m[1]),
      ...[...line.matchAll(/\btext-\[(\d+(?:\.\d+)?)px\]/g)].map((m) => m[1]),
    ];
    for (const v of found) if (!scale.has(Number(v))) violations.push(`${where} ${v}px`);
  }
  assert.deepEqual(violations, []);
});

// A tier color with a permanent opacity is a fourth, unmeasured gray. Opacity
// that toggles back to 1 is a state (disabled, streaming, loading) and is fine.
test("text tier colors are never permanently dimmed with opacity", async () => {
  const violations = [];
  const tierColor = /color:\s*[^;,}]*var\(--text(-muted|-dim)?\)/;
  const faded = (b) => {
    const m = b.match(/opacity:\s*([^;,}\n]+)/);
    if (!m) return false;
    const values = [...m[1].matchAll(/(?<![\w.])(\d*\.?\d+)(?![\w.])/g)].map((v) => Number(v[1]));
    // opacity: 0 hides (reveal-on-hover), it does not create a gray.
    return values.length > 0 && values.every((v) => v < 1) && values.some((v) => v > 0);
  };
  for (const dir of ["components", "app"]) {
    const entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || e.name.includes(".test.") || !/\.(tsx|css)$/.test(e.name)) continue;
      const file = join(e.parentPath, e.name);
      const text = await readFile(file, "utf8");
      const blocks = e.name.endsWith(".css")
        ? [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => !/disabled|@keyframes|%|chevron|icon/.test(m[1])).map((m) => m[0])
        : [...text.matchAll(/[sS]tyle=\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
      for (const b of blocks) {
        if (tierColor.test(b) && faded(b)) violations.push(`${file.slice(root.length)}: ${b.replace(/\s+/g, " ").trim().slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("UI never uses italic; only markdown emphasis may request it", () => {
  const violations = lines
    .filter(({ line, prev }) => (/font-style:\s*italic|fontStyle:[^,}]*"italic"|className=[^>]*\bitalic\b/.test(line))
      && !(/font-style:\s*italic/.test(line) && /\.markdown-body em \{/.test(prev)))
    .map(({ where, line }) => `${where} ${line.trim()}`);
  assert.deepEqual(violations, []);
});

// Icon scale (components/Icons.tsx): an icon's box is its text size + 1
// (11->12, 12->13, 13->14, 14->15; icon-only buttons take their bar's text tier), and
// its stroke stays ~1.1px on screen: strokeWidth = round(1.1 * grid / size, 1).
// 10px micro glyphs (chevrons, close ×) use 3 on the 24 grid or 1.3 on a 10
// grid. Filled marks and illustrations (>= 20px) are exempt.
test("static SVG icons stay on the icon scale", async () => {
  const violations = [];
  for (const dir of ["components", "app"]) {
    const entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || e.name.includes(".test.") || !e.name.endsWith(".tsx")) continue;
      const file = join(e.parentPath, e.name);
      const text = await readFile(file, "utf8");
      for (const m of text.matchAll(/<svg\b[^>]*?>/gs)) {
        const width = Number(m[0].match(/\bwidth="(\d+)"/)?.[1]);
        const grid = Number(m[0].match(/viewBox="0 0 (\d+) \d+"/)?.[1]);
        const stroke = Number(m[0].match(/strokeWidth="([\d.]+)"/)?.[1]);
        if (!width || !stroke || width >= 20) continue;
        const expected = width === 10 ? { 24: 3, 10: 1.3 }[grid] : [12, 13, 14, 15, 16].includes(width) ? Math.round(11 * grid / width) / 10 : NaN;
        if (stroke !== expected) violations.push(`${file.slice(root.length)}:${text.slice(0, m.index).split("\n").length} ${width}px grid ${grid} stroke ${stroke}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

// Text that clips (overflow hidden / ellipsis) is cut at its line box, and Sarasa descenders reach
// ~0.24em: a line-height under 1.3 on the clipping element or on an ancestor it inherits from
// (`.menu-surface` rows held `line-height: 1` around ellipsis spans) shears g/p/y.
test("clipped text never inherits a line-height under 1.3", async () => {
  const violations = [];
  for (const css of ["app/globals.css", "app/settings.css"]) {
    const text = await readFile(join(root, css), "utf8");
    for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const lh = m[2].match(/line-height:\s*([\d.]+)\s*;/);
      if (lh && Number(lh[1]) < 1.3 && /overflow(-x)?:\s*hidden|text-overflow/.test(m[2])) violations.push(`${css} ${m[1].trim().split("\n").pop()}`);
    }
  }
  const globals = await readFile(join(root, "app/globals.css"), "utf8");
  const row = globals.match(/\.menu-surface :is\(\[role="menuitem"\][^{]*\{([^}]*)\}/)?.[1] ?? "";
  if (Number(row.match(/line-height:\s*([\d.]+)/)?.[1]) < 1.3) violations.push("menu-surface option rows");
  const entry = globals.match(/\.directory-picker-entry \{([^}]*)\}/)?.[1] ?? "";
  if (Number(entry.match(/line-height:\s*([\d.]+)/)?.[1]) < 1.3) violations.push("directory-picker-entry");
  assert.deepEqual(violations, []);
});

// Reintroduced once after 1f85d01b5 removed it: inflated every touch input (file search, rename).
test("touch inputs keep their designed font size (iOS zoom is stopped by maximum-scale)", async () => {
  const css = await readFile(join(root, "app/globals.css"), "utf8");
  assert.doesNotMatch(css, /\binput[^{}]*\{\s*font-size:\s*16px\s*!important/);
});

// docs/ui.md (Typography, icons): icon-only buttons rest at --text-dim; only their own hover lifts them.
test("icon buttons rest at --text-dim and row hover never darkens actions", async () => {
  const css = (await readFile(join(root, "app/globals.css"), "utf8"))
    + (await readFile(join(root, "app/settings.css"), "utf8"));
  const restColor = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`))?.[1];
    assert.ok(body, `no base rule for ${selector}`);
    return body.match(/(?:^|\n)\s*color:\s*([^;]+);/)?.[1];
  };
  for (const selector of [
    ".ghost-icon-button", ".file-viewer-icon-button", ".file-row-action", ".session-copy-btn",
    ".config-close-button", ".chat-input-queue-recall", ".message-action-button", ".markdown-table-copy",
    ".markdown-code-action", "[data-step-action]", ".session-row-pin",
  ]) assert.equal(restColor(selector), "var(--text-dim)", selector);
  assert.doesNotMatch(css, /\.session-list-row:[^{]*\.session-row-pin[^{]*\{[^}]*color:/);
  assert.doesNotMatch(css, /\.step-head:[^{]*\[data-step-action\][^{]*\{[^}]*color:/);
});
