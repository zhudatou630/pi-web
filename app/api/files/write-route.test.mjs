import assert from "node:assert/strict";
import { makeJiti } from "../../../lib/__fixtures__/test-helpers.mjs";
import crypto from "node:crypto";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-write-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = makeJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { GET, POST } = await jiti.import("./[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { NextRequest } = await jiti.import("next/server");
const { writeEditedTextFile } = await jiti.import("../../../lib/text-edit-write.ts");

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function fixture() {
  const root = fs.mkdtempSync(path.join(base, "project-"));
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

test("a whole-file read reports the hash a save sends back", async () => {
  const root = fixture();
  const file = path.join(root, "config.yaml");
  const data = await read(file);
  assert.deepEqual(data.edit, { editable: true, sha256: sha256(fs.readFileSync(file)) });

  const saved = await write(file, { text: "a: 1\nb: 3\n", base: data.edit.sha256 });
  assert.equal(saved.status, 200);
  // CRLF in, CRLF out.
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 3\r\n");
  assert.equal(saved.data.sha256, sha256(fs.readFileSync(file)));
});

test("a save over a file that changed since it was read is refused", async () => {
  const root = fixture();
  const file = path.join(root, "config.yaml");
  const { edit } = await read(file);
  fs.writeFileSync(file, "a: 1\r\nb: 9\r\n");
  const saved = await write(file, { text: "a: 2\n", base: edit.sha256 });
  assert.equal(saved.status, 409);
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 9\r\n");
});

test("a save only replaces an existing regular file inside the roots", async () => {
  const root = fixture();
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

  const outside = path.join(base, `outside-${Date.now()}.txt`);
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

test("a read says why a file is not editable", async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "mixed.txt"), "a\r\nb\n");
  assert.deepEqual((await read(path.join(root, "mixed.txt"))).edit, { editable: false, reason: "lineEndings" });
  fs.writeFileSync(path.join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.deepEqual((await read(path.join(root, "latin1.txt"))).edit, { editable: false, reason: "encoding" });
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(300 * 1024));
  assert.deepEqual((await read(path.join(root, "big.txt"))).edit, { editable: false, reason: "size" });
});

test("a save refuses a malformed body", async () => {
  const root = fixture();
  const file = path.join(root, "config.yaml");
  assert.equal((await write(file, { text: 1, base: sha256("") })).status, 400);
  assert.equal((await write(file, { text: "x", base: "nope" })).status, 400);
});

test("a folder replaced by a link while the save waits sends nothing outside the roots", { skip: process.platform === "win32" }, async () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "sub"));
  const file = path.join(root, "sub", "a.txt");
  fs.writeFileSync(file, "same\n");
  // Outside the roots, a file with the very same bytes: the hash alone would pass.
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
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


test("the first chunk hashes raw bytes including a UTF-8 BOM, but UTF-16 stays read-only", async () => {
  const root = fixture();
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

test("a session reference grants read but not write", async () => {
  const root = fixture();
  const outside = path.join(base, "referenced.txt");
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
});

test("write requires trusted, bounded JSON", async () => {
  const file = path.join(fixture(), "config.yaml");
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
  const root = fixture();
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
  const root = fixture();
  const sub = path.join(root, "sub");
  const outside = fs.mkdtempSync(path.join(base, "outside-swap-"));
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
