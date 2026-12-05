import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import crypto from "node:crypto";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { refractor } from "refractor/core";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { NextRequest } from "next/server.js";
import { makeJiti, withAgentDir, makeTempDir } from "../../../lib/__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { GET, POST } = await jiti.import("./[...path]/route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access");
const readFrame = async (reader) => new TextDecoder().decode((await reader.read()).value);

test("watch authorizes a missing target's parent, observes replacement, and releases resources on abort", (t) => withAgentDir(async () => {
  const root = fs.realpathSync(makeTempDir(t)), file = join(root, "file.txt");
  allowFileRoot(root);
  const abort = new AbortController();
  let notify, closes = 0;
  t.mock.method(fs, "watch", (dir, callback) => {
    assert.equal(dir, root);
    notify = callback;
    return { on() {}, close() { closes++; } };
  });
  const params = { params: Promise.resolve({ path: [file.replace(/^\/+/, "")] }) };
  const get = (type) => GET(new NextRequest(`http://localhost/api/files/target?type=${type}`, { signal: abort.signal }), params);
  assert.equal((await get("read")).status, 404);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const res = await get("watch");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  assert.equal(typeof notify, "function");
  const reader = res.body.getReader();
  assert.match(await readFrame(reader), /event: connected[^]*"version":null/);
  for (const text of ["original", "replaced"]) {
    const temp = join(root, "temp.txt");
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
    notify("rename", "file.txt");
    assert.match(await readFrame(reader), /event: change[^]*"version":/);
  }
  t.mock.timers.tick(30_000);
  assert.match(await readFrame(reader), /event: heartbeat/);
  abort.abort();
  assert.equal((await reader.read()).done, true);
  t.mock.timers.tick(60_000);
  assert.equal(closes, 1);
}));

const { streamFile } = await jiti.import("@/lib/file-stream");

test("streamed SVG responses preserve range semantics and restrictive headers", async (t) => {
  const file = join(makeTempDir(t), "image.svg");
  const stream = (range, method = "GET") => streamFile(file, fs.statSync(file), "image/svg+xml", {
    headers: new Headers(range ? { range } : {}), method,
  });
  const check = (res, status, range) => {
    assert.equal(res.status, status);
    assert.equal(res.headers.get("content-range"), range);
    assert.equal(res.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'.*style-src 'unsafe-inline'.*frame-ancestors 'self'/);
  };
  for (const body of ["", "0123456789"]) {
    fs.writeFileSync(file, body);
    const invalid = stream("bytes=-");
    check(invalid, 416, `bytes */${body.length}`);
    assert.equal(await invalid.text(), "");
  }
  for (const [range, expected, bytes] of [["bytes=2-4", "2-4", "234"], ["bytes=2-", "2-9", "23456789"], ["bytes=-3", "7-9", "789"]]) {
    const res = stream(range);
    check(res, 206, `bytes ${expected}/10`);
    assert.equal(await res.text(), bytes);
  }
  const full = stream();
  check(full, 200, null);
  assert.equal(await full.text(), "0123456789");
  for (const range of [undefined, "bytes=2-4"]) assert.equal(stream(range, "HEAD").body, null);
});

const { getFileLanguage: getLanguage } = await jiti.import("@/lib/file-types");
const extensions = `ts tsx mts cts js jsx mjs cjs py rb php lua pl r go rs java kt kts swift scala groovy gradle dart zig
  c cpp h hpp cs mm ex exs hs ml clj nix html htm vue svelte astro css scss less json jsonl yaml yml toml ini cfg conf
  properties xml md mdx markdown tex sh bash zsh fish ps1 psm1 bat cmd sql graphql gql proto dockerfile tf hcl diff patch
  env gitignore txt pdf docx`.split(/\s+/);
const { loadPrismLanguage } = await jiti.import("../../../lib/prism-languages.ts");

test("every source language can be loaded into the PrismLight core", async () => {
  for (const ext of extensions) {
    const language = getLanguage(`sample.${ext}`);
    if (ext !== "txt") assert.notEqual(language, "text", ext);
    if (!["text", "pdf", "word"].includes(language)) {
      await loadPrismLanguage(language);
      assert.equal(refractor.registered(language), true, `${ext}: ${language}`);
      assert.doesNotThrow(() => refractor.highlight("example = 1", language), ext);
    }
  }
  for (const name of ["Dockerfile", "Dockerfile.dev", "Makefile", "GNUmakefile", ".env", ".env.local"]) {
    const language = getLanguage(name);
    await loadPrismLanguage(language);
    assert.equal(refractor.registered(language), true, name);
  }
});

test("common extensions use their own supported grammars", async () => {
  const expected = {
    tsx: "tsx", jsx: "jsx", php: "php", lua: "lua", dart: "dart",
    ini: "ini", cfg: "ini", conf: "ini", ps1: "powershell", psm1: "powershell",
    bat: "batch", cmd: "batch", proto: "protobuf", diff: "diff", patch: "diff",
    scss: "scss", less: "less", mts: "typescript", cts: "typescript",
  };
  for (const [ext, language] of Object.entries(expected)) assert.equal(getLanguage(`file.${ext}`), language);
  assert.equal(getLanguage("analysis.R"), "r");
  assert.equal(getLanguage("plot.m"), "text");
  assert.equal(getLanguage(String.raw`D:\repo\App.tsx`), "tsx");
  assert.equal(getLanguage("/repo/deleted.ts"), "typescript");
  assert.equal(getLanguage("unknown.extension"), "text");
  for (const ext of ["tsx", "jsx"]) {
    await loadPrismLanguage(getLanguage(`App.${ext}`));
    const tokens = JSON.stringify(refractor.highlight('const a = <a href="x">text</a>;', getLanguage(`App.${ext}`)));
    assert.match(tokens, /"tag"/);
    assert.match(tokens, /"attr-name"/);
  }
});

test("component templates never opt into HTML or Markdown preview", () => {
  for (const ext of ["vue", "svelte", "astro"]) assert.equal(getLanguage(`App.${ext}`), "markup");
  assert.deepEqual(extensions.filter((ext) =>
    ["html", "markdown"].includes(getLanguage(`file.${ext}`)),
  ).sort(), ["htm", "html", "markdown", "md", "mdx"]);
});

test("PrismLight renders JSX tags and safely falls back for an unknown grammar", async () => {
  const { default: SyntaxHighlighter } = await jiti.import("react-syntax-highlighter/dist/esm/prism-light.js");
  for (const language of ["jsx", "tsx", "not-a-registered-grammar"]) {
    await loadPrismLanguage(language);
    const html = renderToStaticMarkup(React.createElement(SyntaxHighlighter, { language }, '<a href="x">text</a>'));
    assert.match(html, /&lt;/);
    if (language !== "not-a-registered-grammar") assert.match(html, /class="[^"]*token[^"]*tag/);
  }
});

const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { writeEditedTextFile } = await jiti.import("../../../lib/text-edit-write.ts");

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const root = fs.realpathSync(makeTempDir(t));
  const previous = globalThis.__piAllowedRootsCache;
  t.after(() => { globalThis.__piAllowedRootsCache = previous; });
  fs.writeFileSync(path.join(root, "config.yaml"), "a: 1\r\nb: 2\r\n");
  globalThis.__piAllowedRootsCache = { roots: new Set([root]), expiresAt: Date.now() + 60_000 };
  return root;
}

function params(encoded) {
  return { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) };
}

async function read(target, query = "") {
  const encoded = encodeFilePathForApi(target);
  const response = await GET(new NextRequest(`http://localhost/api/files/${encoded}?type=read${query}`, {
    headers: { host: "localhost" },
  }), params(encoded));
  return response.json();
}

async function write(target, body, headers = {}, raw = false) {
  const encoded = encodeFilePathForApi(target);
  const response = await POST(new NextRequest(`http://localhost/api/files/${encoded}?type=write`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", ...headers },
    body: raw ? body : JSON.stringify(body),
  }), params(encoded));
  return { status: response.status, data: await response.json() };
}

test("a whole-file read reports the hash a save sends back", async (t) => {
  const root = fixture(t);
  const file = path.join(root, "config.yaml");
  const data = await read(file);
  assert.deepEqual(data.edit, { editable: true, sha256: sha256(fs.readFileSync(file)) });

  const saved = await write(file, { text: "a: 1\nb: 3\n", base: data.edit.sha256 });
  assert.equal(saved.status, 200);
  // CRLF in, CRLF out.
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 3\r\n");
  assert.equal(saved.data.sha256, sha256(fs.readFileSync(file)));
});

test("a save over a file that changed since it was read is refused", async (t) => {
  const root = fixture(t);
  const file = path.join(root, "config.yaml");
  const { edit } = await read(file);
  fs.writeFileSync(file, "a: 1\r\nb: 9\r\n");
  const saved = await write(file, { text: "a: 2\n", base: edit.sha256 });
  assert.equal(saved.status, 409);
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 9\r\n");
});

test("a save only replaces an existing regular file inside the roots", async (t) => {
  const root = fixture(t);
  const hash = sha256("");
  assert.equal((await write(path.join(root, "missing.txt"), { text: "x", base: hash })).status, 404);
  assert.equal(fs.existsSync(path.join(root, "missing.txt")), false);

  assert.equal((await write(root, { text: "x", base: hash })).status, 403);
  const directory = path.join(root, "subfolder");
  fs.mkdirSync(directory);
  assert.equal((await write(directory, { text: "x", base: hash })).status, 400);

  fs.mkdirSync(path.join(root, ".git"));
  const config = path.join(root, ".git", "config");
  fs.writeFileSync(config, "");
  assert.deepEqual((await read(config)).edit, { editable: false, reason: "access" });
  assert.equal((await write(config, { text: "x", base: hash })).status, 403);

  const outside = path.join(makeTempDir(t), "outside.txt");
  fs.writeFileSync(outside, "");
  assert.equal((await write(outside, { text: "x", base: hash })).status, 403);
  assert.equal(fs.readFileSync(outside, "utf8"), "");

  if (process.platform !== "win32") {
    fs.symlinkSync(outside, path.join(root, "link.txt"));
    assert.equal((await write(path.join(root, "link.txt"), { text: "x", base: hash })).status, 400);
    assert.equal(fs.readFileSync(outside, "utf8"), "");
    // A link inside the project is shown as its target, but never edited through.
    fs.symlinkSync(path.join(root, "config.yaml"), path.join(root, "inner-link.yaml"));
    const data = await read(path.join(root, "inner-link.yaml"));
    assert.deepEqual(data.edit, { editable: false, reason: "access" });
  }
});

test("a read says why a file is not editable", async (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "mixed.txt"), "a\r\nb\n");
  assert.deepEqual((await read(path.join(root, "mixed.txt"))).edit, { editable: false, reason: "lineEndings" });
  fs.writeFileSync(path.join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.deepEqual((await read(path.join(root, "latin1.txt"))).edit, { editable: false, reason: "encoding" });
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(300 * 1024));
  assert.deepEqual((await read(path.join(root, "big.txt"))).edit, { editable: false, reason: "size" });
});

test("a save refuses a malformed body", async (t) => {
  const root = fixture(t);
  const file = path.join(root, "config.yaml");
  assert.equal((await write(file, { text: 1, base: sha256("") })).status, 400);
  assert.equal((await write(file, { text: "x", base: "nope" })).status, 400);
});

test("a folder replaced by a link while the save waits sends nothing outside the roots", { skip: process.platform === "win32" }, async (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "sub"));
  const file = path.join(root, "sub", "a.txt");
  fs.writeFileSync(file, "same\n");
  // Outside the roots, a file with the very same bytes: the hash alone would pass.
  const outside = makeTempDir(t, "outside-");
  fs.writeFileSync(path.join(outside, "a.txt"), "same\n");

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered;
  const holding = new Promise((resolve) => { entered = resolve; });
  const holder = withFileMutationQueue(file, async () => {
    entered();
    await held;
  });
  await holding;

  const saving = writeEditedTextFile(file, "mine\n", sha256("same\n"), new Set([root]));
  // A later operation on another path waits for the save to register with the SDK queue.
  await withFileMutationQueue(outside, async () => {});
  fs.renameSync(path.join(root, "sub"), path.join(root, "sub-old"));
  fs.symlinkSync(outside, path.join(root, "sub"));
  release();
  await holder;

  await assert.rejects(saving, { status: 403 });
  assert.equal(fs.readFileSync(path.join(outside, "a.txt"), "utf8"), "same\n");
  assert.equal(fs.readFileSync(path.join(root, "sub-old", "a.txt"), "utf8"), "same\n");
});


test("the first chunk hashes raw bytes including a UTF-8 BOM, but UTF-16 stays read-only", async (t) => {
  const root = fixture(t);
  const file = path.join(root, "bom.txt");
  const original = Buffer.from("\uFEFFa\r\n");
  fs.writeFileSync(file, original);
  fs.chmodSync(file, 0o751);
  const mode = fs.statSync(file).mode;
  assert.equal((await read(file)).edit.sha256, sha256(original));
  assert.equal((await write(file, { text: "b\n", base: sha256(original) })).status, 200);
  assert.equal(fs.readFileSync(file, "utf8"), "\uFEFFb\r\n");
  assert.equal(fs.statSync(file).mode, mode);
  assert.equal((await read(file, "&offset=3")).edit, undefined);
  for (const bytes of [[0xff, 0xfe, 0x61, 0], [0xfe, 0xff, 0, 0x61]]) {
    fs.writeFileSync(file, Buffer.from(bytes));
    const data = await read(file);
    assert.equal(data.content, "a");
    assert.deepEqual(data.edit, { editable: false, reason: "encoding" });
  }
});

test("a session reference grants read but not write", (t) => withAgentDir(async () => {
  const root = fixture(t);
  const outside = path.join(makeTempDir(t), "referenced.txt");
  fs.writeFileSync(outside, "referenced");
  const sessionId = "550e8400-e29b-41d4-a716-446655440000";
  const sessions = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", "fixture");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `2026-01-01_${sessionId}.jsonl`), [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: root },
    { type: "message", id: "entry-1", parentId: null, message: { role: "user", content: outside } },
  ].map(JSON.stringify).join("\n") + "\n");
  assert.deepEqual((await read(outside, `&sessionId=${sessionId}`)).edit, { editable: false, reason: "access" });
  assert.equal((await write(outside, { text: "x", base: sha256("referenced") })).status, 403);
}));

test("write requires trusted, bounded JSON", async (t) => {
  const file = path.join(fixture(t), "config.yaml");
  const body = { text: "new", base: sha256(fs.readFileSync(file)) };
  assert.equal((await write(file, body, { origin: "https://untrusted.example" })).status, 403);
  assert.equal((await write(file, body, { "content-type": "text/plain" })).status, 415);
  assert.equal((await write(file, body, { "content-type": "text/plain; x=application/json" })).status, 415);
  assert.equal((await write(file, "{", {}, true)).status, 400);
  assert.equal((await write(file, [])).status, 400);
  assert.equal((await write(file, { ...body, text: "x\r" })).status, 400);
  assert.equal((await write(file, body, { "content-length": String(4 * 1024 * 1024 + 1) })).status, 413);
  assert.equal((await write(file, { ...body, text: "x".repeat(4 * 1024 * 1024) })).status, 413);
  assert.equal(sha256(fs.readFileSync(file)), body.base);
});

test("a disk change during staging is caught before rename and the stage is removed", async (t) => {
  const root = fixture(t);
  const file = path.join(root, "config.yaml");
  const baseHash = sha256(fs.readFileSync(file));
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (destination, ...args) => {
    originalWrite(destination, ...args);
    if (typeof destination === "number") originalWrite(file, "external edit");
  });
  assert.equal((await write(file, { text: "mine", base: baseHash })).status, 409);
  assert.equal(fs.readFileSync(file, "utf8"), "external edit");
  assert.deepEqual(fs.readdirSync(root), ["config.yaml"]);
});

test("a parent swapped during staging never unlinks files in the swapped directory", { skip: process.platform === "win32" }, async (t) => {
  const root = fixture(t);
  const sub = path.join(root, "sub");
  const outside = makeTempDir(t, "outside-swap-");
  fs.mkdirSync(sub);
  const file = path.join(sub, "a.txt");
  fs.writeFileSync(file, "same\n");
  fs.writeFileSync(path.join(outside, "a.txt"), "same\n");
  fs.writeFileSync(path.join(outside, "keep.txt"), "precious\n");
  const baseHash = sha256("same\n");

  const originalOpen = fs.openSync;
  let stagedName = null;
  t.mock.method(fs, "openSync", (target, ...args) => {
    const fd = originalOpen(target, ...args);
    if (typeof target === "string" && path.basename(target).startsWith(".pi-upload-")) {
      stagedName = path.basename(target);
    }
    return fd;
  });
  const originalWrite = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (destination, ...args) => {
    originalWrite(destination, ...args);
    if (typeof destination === "number" && stagedName) {
      // Simulate an external writer swapping `sub` for a symlink to `outside`,
      // even with a file matching the staged name inside `outside`.
      fs.writeFileSync(path.join(outside, stagedName), "do-not-delete\n");
      fs.renameSync(sub, path.join(root, "sub-old"));
      fs.symlinkSync(outside, sub);
      stagedName = null;
    }
  });

  const result = await write(file, { text: "mine\n", base: baseHash });
  assert.notEqual(result.status, 200);
  assert.equal(fs.readFileSync(path.join(outside, "a.txt"), "utf8"), "same\n");
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "precious\n");
  const outsideEntries = fs.readdirSync(outside);
  assert.ok(outsideEntries.some((entry) => entry.startsWith(".pi-upload-")), "must not unlink a file in a swapped directory");
});
