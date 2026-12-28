import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

// Components take colors from the theme tokens in app/globals.css
// (--danger, --success, --warning, --accent, ...; tints via color-mix) so every
// theme recolors them. Allowed literals: black shadows/scrims and white.
// TerminalPanel owns a fixed ANSI palette; the HTML preview frame matches the
// standalone preview document served by app/api/files.
const root = new URL("..", import.meta.url).pathname;
const exempt = new Set(["TerminalPanel.tsx"]);
const allowed = /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,[^)]*\)|#fff(fff)?\b|#f5f5f5|\(#\d+\)|#\d+\)|issue #\d+/gi;

test("components use theme tokens instead of hardcoded colors", async () => {
  const violations = [];
  for (const name of await readdir(join(root, "components"))) {
    if (!name.endsWith(".tsx") || exempt.has(name)) continue;
    const lines = (await readFile(join(root, "components", name), "utf8")).split("\n");
    lines.forEach((line, i) => {
      const rest = line.replace(allowed, "");
      const m = rest.match(/#[0-9a-f]{3,8}\b|rgba?\(/i);
      if (m) violations.push(`components/${name}:${i + 1} ${m[0]}`);
    });
  }
  assert.deepEqual(violations, []);
});

test("filled primary actions and switches use neutral --control-on/--primary, never --accent", async () => {
  const globalCss = await readFile(join(root, "app/globals.css"), "utf8");
  const settingsCss = await readFile(join(root, "app/settings.css"), "utf8");
  assert.match(globalCss, /--control-on: var\(--text\);/);
  assert.match(globalCss, /--primary: var\(--control-on\);/);
  assert.match(settingsCss, /\.config-button-primary \{\n  border-color: var\(--primary\);\n  background: var\(--primary\);\n  color: var\(--primary-contrast\);/);
  assert.match(settingsCss, /\.config-switch\[aria-checked="true"\] \{\n  background: var\(--control-on\);/);
  assert.doesNotMatch(settingsCss, /accent-color: var\(--accent\)/);
  assert.doesNotMatch(settingsCss, /\.config-switch\[aria-checked="true"\][^{]*\{[^}]*var\(--accent/);
  for (const file of ["ChatInput", "ChatWindow", "SessionSidebar", "DirectoryPicker", "ProjectTrustDialog", "ImageGenerationDialog"]) {
    const source = await readFile(new URL(`./${file}.tsx`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /background: "var\(--accent\)"|bg-accent\b/, `${file} fills a primary action with the accent`);
  }
});

test("tokens removed by docs/design.md stay removed", async () => {
  const violations = [];
  for (const dir of ["app", "components", "hooks", "lib"]) {
    for (const name of await readdir(join(root, dir), { recursive: true })) {
      if (!/\.(tsx?|css)$/.test(name)) continue;
      const removed = (await readFile(join(root, dir, name), "utf8")).match(/--(bg-elevated|ui-radius-\w+|ui-shadow-\w+|segmented-\w+|accent-hover|bg-panel|bg-subtle|user-bg|tool-bg|ui-chip-bg|switch-track-off)\b/);
      if (removed) violations.push(`${dir}/${name} ${removed[0]}`);
    }
  }
  assert.deepEqual(violations, []);
});
