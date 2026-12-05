import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

// === next-config.test.mjs ===
{
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("scopes Next.js output file tracing to the pi-web package", async () => {
  const config = await createJiti(import.meta.url).import("../next.config.ts", { default: true });

  assert.equal(config.outputFileTracingRoot, projectRoot);
});

test("the proxy body buffer covers the upload route's 100 MB allowance", async () => {
  // Next caps the buffered request body at 10 MB by default whenever a proxy is
  // present, which silently truncated every upload above that size.
  const { default: config } = await createJiti(import.meta.url).import("../next.config.ts");
  assert.equal(config.experimental.proxyClientMaxBodySize, "128mb");

  const previous = process.env.PI_WEB_MAX_BODY_SIZE;
  try {
    process.env.PI_WEB_MAX_BODY_SIZE = "512kb";
    const sized = await createJiti(import.meta.url, { moduleCache: false })
      .import("../next.config.ts", { default: true });
    assert.equal(sized.experimental.proxyClientMaxBodySize, "512kb");

    // A malformed value must not reach Next as an invalid SizeLimit.
    process.env.PI_WEB_MAX_BODY_SIZE = "not-a-size";
    const invalid = await createJiti(import.meta.url, { moduleCache: false })
      .import("../next.config.ts", { default: true });
    assert.equal(invalid.experimental.proxyClientMaxBodySize, "128mb");
  } finally {
    if (previous === undefined) delete process.env.PI_WEB_MAX_BODY_SIZE;
    else process.env.PI_WEB_MAX_BODY_SIZE = previous;
  }
});
}

// === next-config-esm.test.mjs ===
{
const configUrl = new URL("../next.config.ts", import.meta.url);
const source = await readFile(configUrl, "utf8");

test("resolves config paths without CommonJS globals", async () => {
  assert.doesNotMatch(source, /\b__dirname\b/);
  assert.match(source, /dirname\(fileURLToPath\(import\.meta\.url\)\)/);

  const config = await import(`${configUrl.href}?esm-test`);
  assert.equal(typeof config.default.env.NEXT_PUBLIC_APP_VERSION, "string");
  assert.equal(typeof config.default.env.NEXT_PUBLIC_ICON_VERSION, "string");
});
}

// === instrumentation-node.test.mjs ===
{
const source = await readFile(new URL("../instrumentation-node.ts", import.meta.url), "utf8");

test("server startup starts the pi SDK import after the dispatcher config, without waiting (#964)", () => {
  // Next waits for register() before answering requests, so the import runs in the background.
  assert.match(source, /\n {2}import\("@earendil-works\/pi-coding-agent"\)\.catch\(\(\) => \{\}\);/);
  assert.doesNotMatch(source, /await import\("@earendil-works\//);
  assert.ok(
    source.indexOf("configureHttpDispatcher(readHttpIdleTimeoutMs())") < source.indexOf('import("@earendil-works/pi-coding-agent")'),
    "the dispatcher must be configured before the SDK import starts",
  );
});
}

// === node-version.test.mjs ===
{
const require = createRequire(import.meta.url);
const packageJson = require("../package.json");
const {
  MIN_NODE_VERSION,
  getUnsupportedNodeVersionMessage,
  isNodeVersionSupported,
} = require("../bin/node-version.js");

test("accepts the minimum supported Node.js version and newer versions", () => {
  for (const version of ["22.19.0", "v22.19.0", "22.19.1", "23.0.0"]) {
    assert.equal(isNodeVersionSupported(version), true, version);
  }
});

test("rejects older and invalid Node.js versions", () => {
  for (const version of ["20.19.5", "22.18.99", "invalid"]) {
    assert.equal(isNodeVersionSupported(version), false, version);
  }
});

test("keeps the package engine aligned with the startup check", () => {
  assert.equal(packageJson.engines.node, `>=${MIN_NODE_VERSION}`);
});

test("reports both the required and current Node.js versions", () => {
  const message = getUnsupportedNodeVersionMessage("20.19.5");
  assert.match(message, /requires Node\.js 22\.19\.0 or newer/);
  assert.match(message, /Current Node\.js version: 20\.19\.5/);
});
}

// === dev-checks.test.mjs ===
{
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { computeWorkspaceStamp, escapeTestGlob, needsIsolatedProcess } = await import("../scripts/dev-checks.mjs");

test("computeWorkspaceStamp tracks root/subdir files and ignores excluded directories", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-web-stamp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "lib"), { recursive: true });
  mkdirSync(path.join(root, ".pi"), { recursive: true });
  mkdirSync(path.join(root, ".next", "types"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), "{}");
  writeFileSync(path.join(root, "package-lock.json"), "{}");
  writeFileSync(path.join(root, "lib", "a.ts"), "export const x = 1;\n");

  const opts = { rootDir: root, includeRootFiles: true, dirs: ["lib"], extraDirs: [".next/types"] };
  const base = computeWorkspaceStamp(opts);
  writeFileSync(path.join(root, ".pi", "ignored.ts"), "export const y = 2;\n");
  assert.equal(computeWorkspaceStamp(opts), base);

  writeFileSync(path.join(root, "root-entry.ts"), "export const r = 1;\n");
  const afterRoot = computeWorkspaceStamp(opts);
  assert.notEqual(afterRoot, base);

  writeFileSync(path.join(root, "lib", "a.ts"), "export const x = 22;\n");
  const afterEdit = computeWorkspaceStamp(opts);
  assert.notEqual(afterEdit, afterRoot);

  writeFileSync(path.join(root, ".next", "types", "routes.d.ts"), "export {};\n");
  const afterExtra = computeWorkspaceStamp(opts);
  assert.notEqual(afterExtra, afterEdit);
});

test("escapeTestGlob and needsIsolatedProcess handle bracket routes and global/env mutations", () => {
  assert.equal(escapeTestGlob("app/api/sessions/[id]/fork/route.test.mjs"), "app/api/sessions/[[]id]/fork/route.test.mjs");
  assert.equal(needsIsolatedProcess("lib/foo.integration.test.mjs", "test('x', () => {})"), true);
  assert.equal(needsIsolatedProcess("components/Foo.test.mjs", "globalThis.window = {};"), true);
  assert.equal(needsIsolatedProcess("lib/unread.test.mjs", "delete globalThis[key];"), true);
  assert.equal(needsIsolatedProcess("lib/env.test.mjs", "const v = process.env[k];"), true);
  assert.equal(needsIsolatedProcess("lib/foo.test.mjs", "t.mock.timers.enable();"), true);
  assert.equal(needsIsolatedProcess("app/route.test.mjs", "createJiti(import.meta.url, { moduleCache: false })"), true);
  assert.equal(needsIsolatedProcess("lib/pure.test.mjs", "import test from 'node:test'; test('ok', () => {});"), false);
});
}
