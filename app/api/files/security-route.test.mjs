import assert from "node:assert/strict";
import { makeJiti } from "../../../lib/__fixtures__/test-helpers.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-security-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
const previousCache = globalThis.__piAllowedRootsCache;
const previousRoots = globalThis.__piAdditionalAllowedRoots;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousCache;
  globalThis.__piAdditionalAllowedRoots = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const { GET: files, POST: upload, DELETE: remove } = await jiti.import("./[...path]/route.ts");
const { GET: diff } = await jiti.import("../git/diff/route.ts");
const { GET: index } = await jiti.import("../file-index/route.ts");
const { GET: status } = await jiti.import("../git/status/route.ts");
const { getGitStatus } = await jiti.import("../../../lib/git-changes.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { isFilePathReferencedBySession } = await jiti.import("../../../lib/session-file-references.ts");
const { isApiRequestAllowed } = await jiti.import("../../../lib/request-security.ts");
const { NextRequest } = await jiti.import("next/server");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
function fixture() {
  const root = fs.mkdtempSync(path.join(base, "repo-"));
  git(root, "init", "--quiet");
  allowFileRoot(root);
  return root;
}
function request(handler, pathname, query) {
  const url = new URL(`http://localhost${pathname}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return handler(new NextRequest(url));
}
test("uploads accept files above 25 MiB and reject aggregate oversize before any write", async (t) => {
  const root = fixture();
  let selected = [new File([Buffer.alloc(26 * 1024 * 1024, 0x61)], "large.txt")];
  t.mock.method(Response.prototype, "formData", async () => ({ getAll: (key) => key === "files" ? selected : selected.map((file) => file.name) }));
  const post = (headers = {}) => upload(new NextRequest("http://localhost/api/files/target?type=upload", {
    method: "POST", body: "multipart fixture", headers: { host: "localhost", ...headers },
  }), { params: Promise.resolve({ path: [root.replace(/^\/+/, "")] }) });
  const large = await post();
  assert.equal(large.status, 200);
  assert.deepEqual((await large.json()).uploaded, ["large.txt"]);
  assert.equal(fs.statSync(path.join(root, "large.txt")).size, 26 * 1024 * 1024);
  selected = [new File(["a"], "first.txt"), new File(["b"], "second.txt")];
  Object.defineProperty(selected[1], "size", { value: 100 * 1024 * 1024 });
  assert.equal((await post()).status, 413);
  assert.equal(fs.existsSync(path.join(root, "first.txt")), false);
  assert.equal(fs.existsSync(path.join(root, "second.txt")), false);
  assert.equal((await post({ "content-length": String(101 * 1024 * 1024 + 1) })).status, 413);
});

test("upload preflight and writes authorize nested directories and reject traversal and symlink escapes", async () => {
  const root = fixture();
  const nested = path.join(root, "src", "deep");
  fs.mkdirSync(nested, { recursive: true });
  const outside = fs.mkdtempSync(path.join(base, "upload-outside-"));
  link(outside, path.join(root, "escape"));
  link(nested, path.join(root, "inside"));
  const existingFile = path.join(root, "file.txt");
  fs.writeFileSync(existingFile, "original");
  async function post(directory, type, fileName = "uploaded.txt") {
    const body = type === "upload-check" ? JSON.stringify({ paths: [fileName] }) : new FormData();
    if (body instanceof FormData) {
      body.append("files", new File(["uploaded"], "payload"));
      body.append("paths", fileName);
    }
    return upload(new NextRequest(`http://localhost/api/files/target?type=${type}`, {
      method: "POST", body,
      headers: { host: "localhost", ...(type === "upload-check" ? { "Content-Type": "application/json" } : {}) },
    }), { params: Promise.resolve({ path: [directory.replace(/^\/+/, "")] }) });
  }
  for (const type of ["upload-check", "upload"]) {
    for (const directory of [outside, path.join(root, "escape"), `${root}/src/../src/deep`, `${root}/escape/../src`]) {
      assert.equal((await post(directory, type)).status, 403, `${type}: ${directory}`);
    }
    assert.equal((await post(existingFile, type)).status, 400);
    assert.equal((await post(path.join(root, "missing"), type)).status, 404);
    if (type === "upload-check") assert.equal((await post(nested, type, "../bad.txt")).status, 400);
  }
  assert.equal((await post(nested, "upload-check")).status, 200);
  const written = await post(nested, "upload");
  assert.equal(written.status, 200);
  assert.deepEqual((await written.json()).uploaded, ["uploaded.txt"]);
  assert.equal(fs.readFileSync(path.join(nested, "uploaded.txt"), "utf8"), "uploaded");
  assert.equal(fs.existsSync(path.join(root, "uploaded.txt")), false);
  assert.equal(fs.existsSync(path.join(outside, "uploaded.txt")), false);
  assert.deepEqual((await (await post(nested, "upload-check")).json()).conflicts, ["uploaded.txt"]);
  assert.equal((await post(path.join(root, "inside"), "upload", "via-link.txt")).status, 200);
  assert.equal(fs.readFileSync(path.join(nested, "via-link.txt"), "utf8"), "uploaded");
});

test("nested upload refuses linked or non-directory segments and hides EEXIST filesystem paths", async (t) => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "blocked-upload-"));
  link(outside, path.join(root, "linked"));
  fs.writeFileSync(path.join(root, "plain"), "keep");
  async function send(paths) {
    const body = new FormData();
    for (const relative of paths) {
      body.append("files", new File(["new"], "payload"));
      body.append("paths", relative);
    }
    return upload(new NextRequest("http://localhost/api/files/target?type=upload", {
      method: "POST", body, headers: { host: "localhost" },
    }), { params: Promise.resolve({ path: [root.replace(/^\/+/, "")] }) });
  }
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (target, flag, mode) => {
    if (flag === "wx" && target === path.join(root, "batch", "taken")) fs.closeSync(open(target, "wx"));
    return open(target, flag, mode);
  });
  const response = await send(["linked/no", "plain/no", "batch/taken", "batch/deep/yes"]);
  assert.equal(response.status, 207);
  const result = await response.json();
  assert.deepEqual(result.uploaded, ["batch/deep/yes"]);
  assert.deepEqual(result.errors.map(({ name }) => name), ["linked/no", "plain/no", "batch/taken"]);
  assert.equal(result.errors.at(-1).error, "Already exists");
  assert.equal(fs.statSync(path.join(root, "batch", "taken")).size, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal((await send([".GIT/HEAD"])).status, 400);
});

test("file mutation routes require same origin and protect Git paths before lookup", async () => {
  const root = fixture();
  const at = (...segments) => path.join(root, ...segments);
  const call = (method, target, type, body, crossSite = false) => (method === "DELETE" ? remove : upload)(
    new NextRequest(`http://localhost/api/files/target?type=${type}`, {
      method, body: body && JSON.stringify(body),
      headers: { host: "localhost", "sec-fetch-site": crossSite ? "cross-site" : "same-origin" },
    }), { params: Promise.resolve({ path: [target.replace(/^\/+/, "")] }) },
  );
  assert.equal((await call("POST", root, "mkdir", { name: "docs" }, true)).status, 403);
  assert.equal((await call("POST", root, "mkdir", { name: "docs" })).status, 200);
  fs.writeFileSync(at("docs", "test.txt"), "saved");
  assert.equal((await call("DELETE", at(".GIT", "HEAD"), "delete")).status, 403);
  assert.equal((await call("POST", at("docs"), "move", { directory: at(".GIT", "missing") })).status, 403);
  assert.equal((await call("DELETE", root, "delete")).status, 403);
  assert.equal((await call("POST", at("docs"), "rename", { name: "renamed" })).status, 200);
  assert.equal((await call("DELETE", at("renamed"), "delete", undefined, true)).status, 403);
  // A folder needs the explicit recursive confirmation; a file-delete request leaves it intact.
  assert.equal((await call("DELETE", at("renamed"), "delete")).status, 409);
  assert.equal(fs.readFileSync(at("renamed", "test.txt"), "utf8"), "saved");
  assert.equal((await call("DELETE", at("renamed"), "delete&recursive=1")).status, 200);
  assert.equal(fs.existsSync(at("renamed")), false);
});

const diffRequest = (cwd, filePath) => request(diff, "/api/git/diff", { cwd, path: filePath });
const link = (target, destination) => fs.symlinkSync(target, destination, process.platform === "win32" ? "junction" : "dir");

test("path kind distinguishes folders from extensionless files without broadening Files access", async () => {
  const root = fixture();
  const folder = path.join(root, "贵阳 出差.pdf");
  const file = path.join(root, "README");
  const outside = fs.mkdtempSync(path.join(base, "kind-outside-"));
  const escape = path.join(root, "escape");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, "hello");
  link(outside, escape);

  const sessionId = "550e8400-e29b-41d4-a716-446655440001";
  const sessions = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", "fixture");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `2026-01-01_${sessionId}.jsonl`), [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: root },
    { type: "message", id: "entry-1", parentId: null, message: { role: "user", content: outside } },
  ].map(JSON.stringify).join("\n") + "\n");
  assert.equal(await isFilePathReferencedBySession(outside, sessionId), true);

  const kind = (target) => files(new NextRequest(`http://localhost/api/files/x?type=kind&sessionId=${sessionId}`), {
    params: Promise.resolve({ path: [target.replace(/^\/+/, "")] }),
  });
  assert.deepEqual(await (await kind(folder)).json(), { isDirectory: true });
  assert.deepEqual(await (await kind(file)).json(), { isDirectory: false });
  assert.equal((await kind(outside)).status, 403);
  assert.equal((await kind(escape)).status, 403);
  assert.equal((await kind(path.join(root, "missing"))).status, 404);
});

test("text reads decode UTF-16 BOMs before binary detection, while real NUL data is refused", async () => {
  const root = fixture();
  const content = "Text 你好 😀";
  for (const endian of ["le", "be"]) {
    const bytes = Buffer.from("\uFEFF" + content, "utf16le");
    if (endian === "be") bytes.swap16();
    const file = path.join(root, `${endian}.txt`);
    fs.writeFileSync(file, bytes);
    const response = await files(new NextRequest("http://localhost/api/files/target?type=read"), {
      params: Promise.resolve({ path: [file.replace(/^\/+/, "")] }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.content, content);
    assert.equal(body.nextOffset, bytes.length);
  }
  const binary = path.join(root, "binary.txt");
  fs.writeFileSync(binary, Buffer.from([0, 1, 2]));
  assert.equal((await files(new NextRequest("http://localhost/api/files/target?type=read"), {
    params: Promise.resolve({ path: [binary.replace(/^\/+/, "")] }),
  })).status, 415);
});

test("cross-site PDF navigation keeps file authorization and script-free response headers", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "pdf-outside-"));
  const pdf = "%PDF-1.4\n%%EOF\n";
  for (const dir of [root, outside]) fs.writeFileSync(path.join(dir, "Paper.PDF"), pdf);
  link(outside, path.join(root, "escape"));
  async function read(filePath) {
    const req = new NextRequest(`http://localhost/api/files/${filePath.replace(/^\/+/, "")}?type=read`, {
      headers: { host: "localhost", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1" },
    });
    assert.equal(isApiRequestAllowed(req), true, "the proxy allows only the navigation, not the file");
    return files(req, { params: Promise.resolve({ path: filePath.replace(/^\/+/, "").split("/") }) });
  }
  const response = await read(path.join(root, "Paper.PDF"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await response.text(), pdf);
  assert.equal((await read(path.join(outside, "Paper.PDF"))).status, 403);
  assert.equal((await read(path.join(root, "escape", "Paper.PDF"))).status, 403);
});

test("only a live assistant can authorize a streamed file; misses fall back to the session on disk", async (t) => {
  const sessionId = "550e8400-e29b-41d4-a716-446655440002";
  const sessions = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", "fixture");
  fs.mkdirSync(sessions, { recursive: true });
  t.mock.method(os, "homedir", () => "/home/alex");
  const cwd = "/home/shared/project";
  const sessionFile = path.join(sessions, "2026-01-01_" + sessionId + ".jsonl");
  const header = [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd },
    { type: "message", id: "m1", parentId: null, message: { role: "user", content: "[notes](~/notes.md#L1C2)" } },
  ].map(JSON.stringify).join("\n") + "\n";
  fs.writeFileSync(sessionFile, header);
  const live = { cwd, isAlive: () => true, streamingMessage: {
    role: "assistant", content: [{ type: "text", text: "![shot](~/my%20shot.png) [log](sandbox:/tmp/log.txt)" }],
  } };
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[sessionId, live], ["invalid", live]]);
  t.after(() => { globalThis.__piSessions = previous; });
  const references = (file) => isFilePathReferencedBySession(file, sessionId);
  assert.equal(await isFilePathReferencedBySession("/tmp/log.txt", "invalid"), false);
  assert.equal(await references("/tmp/log.txt"), true);
  assert.equal(await references("/home/alex/my shot.png"), true);
  assert.equal(await references("/home/shared/my shot.png"), false);
  assert.equal(await references("/home/shared/notes.md"), false);
  assert.equal(await references("/home/alex/notes.md"), true);
  live.streamingMessage.role = "toolResult";
  assert.equal(await references("/tmp/log.txt"), false);
  live.streamingMessage.role = "assistant";
  live.isAlive = () => false;
  assert.equal(await references("/tmp/log.txt"), false);
  assert.equal(await references("/home/alex/notes.md"), true);

  for (const [reference, name] of [
    ["[notes](~/Project Reports/notes.md)", "Project Reports/notes.md"],
    ["[copy](~/./.env%20backup)", ".env backup"],
    ["[copy](~/.env%20backup)", ".env backup"],
    ["[copy](~/.env备份)", ".env备份"],
    ["[copy](<~/.env backup (2)>)", ".env backup (2)"],
    ["[copy](~/.env(old(1)))", ".env(old(1))"],
    ["~/.env backup", ".env backup"],
    ["~/.env备份", ".env备份"],
    ["~/.env's backup", ".env's backup"],
    ['"~/.env\'s backup"', ".env's backup"],
    ['~/.env"backup', '.env"backup'],
    [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "~/.env:123" } }, ".env:123"],
    [{
      type: "toolCall", id: "m1", name: "agy_tool",
      arguments: { title: "move", kind: "move", source: "~/.env:123", destination: "~/.env:123", path: "~/.env:123" },
    }, ".env:123"],
  ]) {
    const block = typeof reference === "string" ? { type: "text", text: reference } : reference;
    const message = { role: "assistant", content: [block] };
    const entry = JSON.stringify({ type: "message", id: "m2", parentId: "m1", message });
    for (const streaming of [true, false]) {
      live.isAlive = () => streaming;
      live.streamingMessage = message;
      fs.writeFileSync(sessionFile, streaming ? header : header + entry + "\n");
      const label = (streaming ? "live: " : "disk: ") + JSON.stringify(reference);
      assert.equal(await references("/home/alex/.env"), false, label);
      assert.equal(await references("/home/alex/" + name), true, label);
    }
  }
});

test("files and file-index refuse traversal, including the session-reference exception", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  link(outside, path.join(root, "linked"));
  for (const directory of [root, outside]) fs.writeFileSync(path.join(directory, "secret.txt"), "secret");
  const sessionId = "550e8400-e29b-41d4-a716-446655440000";
  const externalPath = `${outside}/linked/../secret.txt`;
  link(root, path.join(outside, "linked"));
  const sessions = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", "fixture");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `2026-01-01_${sessionId}.jsonl`), [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: root },
    { type: "message", id: "entry-1", parentId: null, message: { role: "user", content: externalPath } },
  ].map(JSON.stringify).join("\n") + "\n");
  assert.equal(await isFilePathReferencedBySession(externalPath, sessionId), true);
  for (const filePath of [`${root}/linked/../secret.txt`, externalPath]) {
    const response = await files(new NextRequest(`http://localhost/api/files/x?type=read&sessionId=${sessionId}`), {
      // One decoded catch-all segment can contain slashes from %2F.
      params: Promise.resolve({ path: [filePath.replace(/^\/+/, "")] }),
    });
    assert.equal(response.status, 403);
  }
  assert.equal((await request(index, "/api/file-index", { cwd: `${root}/linked/..` })).status, 403);
});

test("file-index returns a conflicted path only once", async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "conflicted.txt"), "conflict\n");
  const oid = git(root, "hash-object", "-w", "conflicted.txt").trim();
  execFileSync("git", ["-C", root, "update-index", "--index-info"], {
    input: [1, 2, 3].map(stage => `100644 ${oid} ${stage}\tconflicted.txt\n`).join(""),
  });
  const response = await request(index, "/api/file-index", { cwd: root });
  assert.deepEqual((await response.json()).files, ["conflicted.txt"]);
});

test("path query parameters preserve trailing spaces", { skip: process.platform === "win32" }, async () => {
  const parent = fixture();
  const root = path.join(parent, "project ");
  fs.mkdirSync(root);
  git(root, "init", "--quiet");
  const file = path.join(root, "notes.txt ");
  fs.writeFileSync(file, "new\n");
  const indexed = await request(index, "/api/file-index", { cwd: root });
  assert.equal(indexed.status, 200);
  assert.deepEqual((await indexed.json()).files, ["notes.txt "]);
  const state = await request(status, "/api/git/status", { cwd: root });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).files[0].filePath, file);
  const result = await diffRequest(root, file);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).supported, true);
});

test("git target authorization refuses outside/dangling links and preserves deleted diffs", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(base, "diff-outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside secret\n");
  link(outside, path.join(root, "linked"));
  assert.equal((await diffRequest(root, path.join(root, "linked", "secret.txt"))).status, 403);
  const missing = path.join(root, "linked", "missing-parent", "missing.txt");
  assert.equal((await diffRequest(root, missing)).status, 403);
  fs.rmSync(outside, { recursive: true });
  assert.equal((await diffRequest(root, missing)).status, 403);
  assert.equal((await diffRequest(root, `${root}/unused/../missing.txt`)).status, 403);

  const child = path.join(root, "parent", "child");
  fs.mkdirSync(child, { recursive: true });
  const targets = [path.join(root, "deleted.txt"), path.join(child, "deleted.txt")];
  for (const file of targets) fs.writeFileSync(file, "tracked original\n");
  git(root, "add", "deleted.txt", "parent");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture");
  fs.unlinkSync(targets[0]);
  fs.rmSync(path.join(root, "parent"), { recursive: true });
  for (const file of targets) {
    const response = await diffRequest(root, file);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.supported, true);
    assert.equal(result.status, "deleted");
    assert.match(result.patch, /-tracked original/);
  }
  assert.deepEqual(await (await diffRequest(root, path.join(root, "absent", "file.txt"))).json(), { supported: false });
});

test("read-only file-index, status and diff never execute a repository fsmonitor hook", { skip: process.platform === "win32" }, async () => {
  const root = fixture();
  const file = path.join(root, "tracked.txt");
  fs.writeFileSync(file, "original\n");
  git(root, "add", ".");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture");
  fs.writeFileSync(file, "changed\n");
  const marker = path.join(base, "hook-ran");
  const hook = path.join(base, "fsmonitor-hook");
  fs.writeFileSync(hook, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdout.write('token\\0');\n`, { mode: 0o755 });
  git(root, "config", "core.fsmonitor", hook);
  git(root, "status", "--porcelain");
  assert.equal(fs.existsSync(marker), true, "fixture hook must actually execute");
  fs.unlinkSync(marker);
  assert.equal((await request(index, "/api/file-index", { cwd: root })).status, 200);
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await getGitStatus(root)).isGitRepository, true);
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await diffRequest(root, file)).status, 200);
  assert.equal(fs.existsSync(marker), false);
});

test("file-index keeps clean git repos non-truncated, deduplicates directory symlinks, and searches gitignored files", async () => {
  const root = fixture();
  git(root, "init", "--quiet");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "app.ts"), "export {};\n");
  git(root, "add", ".");

  const clean = await (await request(index, "/api/file-index", { cwd: root, version: "v1" })).json();
  assert.equal(clean.clientTruncated, false);
  assert.deepEqual(clean.files, ["src/app.ts"]);

  // Add a gitignored directory with an html report and an internal directory symlink.
  fs.writeFileSync(path.join(root, ".gitignore"), "data/\n");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "report.html"), "<h1>ok</h1>\n");
  link(path.join(root, "src"), path.join(root, "src-link"));
  link(path.join(root, "src"), path.join(root, "src-link-2"));
  git(root, "add", ".gitignore", "src-link", "src-link-2");

  const withIgnored = await (await request(index, "/api/file-index", { cwd: root, version: "v2" })).json();
  assert.equal(withIgnored.clientTruncated, true);

  const htmlHits = await (await request(index, "/api/file-index", { cwd: root, q: "html", version: "v2" })).json();
  assert.deepEqual(htmlHits.matches.map((m) => m.path), ["data/report.html"]);

  const linkHits = await (await request(index, "/api/file-index", { cwd: root, q: "src-link", version: "v2" })).json();
  assert.deepEqual(
    linkHits.matches.filter((m) => m.path === "src-link" || m.path === "src-link-2"),
    [{ path: "src-link", isDir: true }, { path: "src-link-2", isDir: true }],
  );
  const fileOnlyHits = await (await request(index, "/api/file-index", { cwd: root, q: "src-link", kind: "file", version: "v2" })).json();
  assert.ok(!fileOnlyHits.matches.some((m) => m.path === "src-link" || m.path === "src-link-2"));

  // True non-git workspace with an empty directory marks clientTruncated so @ search finds the empty dir.
  const nonGit = fs.mkdtempSync(path.join(base, "non-git-"));
  allowFileRoot(nonGit);
  fs.mkdirSync(path.join(nonGit, "empty-dir"));
  fs.writeFileSync(path.join(nonGit, "readme.md"), "hi\n");
  const nonGitPlain = await (await request(index, "/api/file-index", { cwd: nonGit })).json();
  assert.equal(nonGitPlain.clientTruncated, true);
  const nonGitSearch = await (await request(index, "/api/file-index", { cwd: nonGit, q: "empty-dir" })).json();
  assert.deepEqual(nonGitSearch.matches, [{ path: "empty-dir", isDir: true }]);
});

test("file-index deduplicates concurrent builds, prevents stale out-of-order cache writes, and cleans up failures", async (t) => {
  const dir = fs.mkdtempSync(path.join(base, "concurrent-index-"));
  allowFileRoot(dir);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");

  const realReaddir = fs.promises.readdir.bind(fs.promises);
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  let mode = "dedup";
  let readdirCalls = 0;
  let dedupGate = deferred();
  let slowGate = deferred();
  let slowStarted = deferred();
  let failOnce = true;

  t.mock.method(fs.promises, "readdir", (target, options) => {
    if (target !== dir) return realReaddir(target, options);
    readdirCalls += 1;
    if (mode === "dedup") {
      return dedupGate.promise.then(() => realReaddir(target, options));
    }
    if (mode === "out-of-order") {
      mode = "pass";
      return realReaddir(target, options).then((entries) => {
        slowStarted.resolve();
        return slowGate.promise.then(() => entries);
      });
    }
    if (mode === "fail-once" && failOnce) {
      failOnce = false;
      throw new Error("simulated readdir failure");
    }
    return realReaddir(target, options);
  });

  // 1. Concurrent requests for the same cwd + version share one in-flight build.
  const p1 = request(index, "/api/file-index", { cwd: dir, version: "v1" });
  const p2 = request(index, "/api/file-index", { cwd: dir, version: "v1" });
  while (readdirCalls === 0) await new Promise((r) => setTimeout(r, 5));
  assert.equal(globalThis.__piFileIndexPending?.size, 1);
  dedupGate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual((await r1.json()).files, ["a.txt"]);
  assert.deepEqual((await r2.json()).files, ["a.txt"]);
  assert.equal(readdirCalls, 1, "concurrent requests must share a single build");
  assert.equal(globalThis.__piFileIndexPending?.size, 0);

  // 2. An older build finishing after a newer build must not overwrite the shared cwd cache, even if the newer entry was evicted in between.
  mode = "out-of-order";
  const slowReq = request(index, "/api/file-index", { cwd: dir, version: "v2-slow" });
  await slowStarted.promise;
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  const fastRes = await request(index, "/api/file-index", { cwd: dir, version: "v3-fast" });
  assert.deepEqual((await fastRes.json()).files.sort(), ["a.txt", "b.txt"]);
  // Evict v3 from the shared cache before v2 resolves.
  for (let i = 0; i < 20; i += 1) {
    const other = fs.mkdtempSync(path.join(base, `evict-${i}-`));
    allowFileRoot(other);
    await request(index, "/api/file-index", { cwd: other });
  }
  assert.equal(globalThis.__piFileIndexCache?.has(dir), false);
  slowGate.resolve();
  const slowRes = await slowReq;
  assert.deepEqual((await slowRes.json()).files, ["a.txt"]);
  assert.equal(globalThis.__piFileIndexCache?.has(dir), false, "evicted newer build must not let stale build publish");
  assert.equal(globalThis.__piFileIndexBuilds?.size, 0, "completed cwd sequence state is retired");
  const unversioned = await request(index, "/api/file-index", { cwd: dir });
  assert.deepEqual((await unversioned.json()).files.sort(), ["a.txt", "b.txt"], "next unversioned read sees fresh listing, not stale v2");

  // 3. A failed build clears pending and build state so subsequent retries recover cleanly.
  mode = "fail-once";
  const failed = await request(index, "/api/file-index", { cwd: dir, version: "v4-retry" });
  assert.equal(failed.status, 500);
  assert.equal(globalThis.__piFileIndexPending?.size, 0);
  assert.equal(globalThis.__piFileIndexBuilds?.size, 0);
  const recovered = await request(index, "/api/file-index", { cwd: dir, version: "v4-retry" });
  assert.equal(recovered.status, 200);
  assert.deepEqual((await recovered.json()).files.sort(), ["a.txt", "b.txt"]);
});
