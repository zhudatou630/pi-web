import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { makeJiti, withAgentDir, makeTempDir } from "../../../lib/__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { GET } = await jiti.import("./[...path]/route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access");
const readFrame = async (reader) => new TextDecoder().decode((await reader.read()).value);

test("watch authorizes a missing target's parent, observes replacement, and releases resources on abort", (t) => withAgentDir(async () => {
  const root = makeTempDir(t), file = join(root, "file.txt");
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
