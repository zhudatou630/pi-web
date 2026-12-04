import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createJiti } from "jiti";
import { refractor } from "refractor/core";

const jiti = createJiti(import.meta.url);
const { loadPrismLanguage, loadPrismLanguages, prismLanguageReady, prismLanguagesReady } = await jiti.import("./prism-languages.ts");
const { PRISM_LANGUAGE_MODULES } = await jiti.import("./prism-language-table.ts");

test("one language loads into the PrismLight core, with aliases and only its dependencies", async () => {
  assert.equal(prismLanguageReady("typescript"), false);
  assert.equal(prismLanguageReady("javascript"), false);
  const first = loadPrismLanguage("TS");
  assert.equal(loadPrismLanguage("typescript"), first, "aliases share the same in-flight load");
  assert.equal(prismLanguageReady("ts"), false);
  await first;

  for (const name of ["typescript", "ts", "javascript", "js"]) {
    assert.equal(refractor.registered(name), true, name);
    assert.equal(prismLanguageReady(name), true, name);
  }
  assert.equal(prismLanguageReady("Ts"), true);
  assert.equal(refractor.registered("python"), false);
  assert.equal(prismLanguageReady("python"), false);
  const tree = refractor.highlight("const a: number = 1;", "ts");
  assert.ok(tree.children.some((node) => node.type === "element"), "ts is tokenized");
});

test("empty, unknown and inherited names are ready without a load", async () => {
  for (const name of [undefined, "", "text", "not-a-grammar", "constructor", "__proto__", "toString"]) {
    assert.equal(prismLanguageReady(name), true, name);
    await loadPrismLanguage(name);
  }
});

test("a batch waits only for its requested languages, including extension-only modules", async () => {
  const langs = ["sh", "bash", "js-extras", "text"];
  assert.equal(prismLanguagesReady(langs), false);
  await loadPrismLanguages(langs);
  assert.equal(prismLanguagesReady(langs), true);
  assert.equal(refractor.registered("sh"), true);
  assert.equal(refractor.registered("js-extras"), false, "it extends JavaScript without naming a new grammar");
  assert.equal(refractor.registered("python"), false);
});

test("HTML highlights embedded script and style blocks even when JS/CSS loaded first", async () => {
  // javascript was already registered by the earlier TypeScript test; load css first too.
  await loadPrismLanguage("css");
  assert.equal(refractor.registered("javascript"), true);
  assert.equal(refractor.registered("css"), true);
  assert.equal(prismLanguageReady("html"), false);
  await loadPrismLanguage("html");
  assert.equal(prismLanguageReady("html"), true);

  const tree = refractor.highlight("<style>body { color: red; }</style><script>const a = 1;</script>", "html");
  const hasClass = (node, cls) => {
    if (node.type === "element" && node.properties?.className?.includes(cls)) return true;
    return Array.isArray(node.children) && node.children.some((child) => hasClass(child, cls));
  };
  assert.ok(hasClass(tree, "keyword"), "embedded JS inside <script> is tokenized");
  assert.ok(hasClass(tree, "property"), "embedded CSS inside <style> is tokenized");
});

test("a failed load can be retried", async (t) => {
  const load = PRISM_LANGUAGE_MODULES.python;
  const loader = t.mock.method(PRISM_LANGUAGE_MODULES, "python", () => Promise.reject(new Error("chunk unavailable")));
  await assert.rejects(loadPrismLanguage("py"), /chunk unavailable/);
  assert.equal(prismLanguageReady("python"), false);
  loader.mock.restore();
  assert.equal(PRISM_LANGUAGE_MODULES.python, load);
  await loadPrismLanguage("python");
  assert.equal(prismLanguageReady("py"), true);
});

test("the lazy import and alias tables match every installed refractor language module", () => {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { readdirSync } from "node:fs";
    import { createJiti } from "jiti";
    const { PRISM_LANGUAGE_MODULES, PRISM_LANGUAGE_ALIASES } =
      await createJiti(import.meta.url).import("./lib/prism-language-table.ts");

    const dir = new URL("../lang/", import.meta.resolve("refractor/core"));
    const names = readdirSync(dir).filter((file) => file.endsWith(".js")).map((file) => file.slice(0, -3)).sort();
    assert.deepEqual(Object.keys(PRISM_LANGUAGE_MODULES).sort(), names);
    const aliases = {};
    for (const name of names) {
      const { default: syntax } = await import(new URL(name + ".js", dir));
      assert.equal(syntax.displayName, name);
      assert.equal((await PRISM_LANGUAGE_MODULES[name]()).default, syntax, name);
      for (const alias of syntax.aliases ?? []) {
        assert.ok(!Object.hasOwn(aliases, alias) && !Object.hasOwn(PRISM_LANGUAGE_MODULES, alias), alias);
        aliases[alias] = name;
      }
    }
    assert.deepEqual(PRISM_LANGUAGE_ALIASES, aliases);
  `], { cwd: new URL("../", import.meta.url) });
});
