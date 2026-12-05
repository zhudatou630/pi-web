import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq } from "../../../../lib/__fixtures__/test-helpers.mjs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const { POST } = await jiti.import("./route.ts");
const { projectIdentityKey } = await jiti.import("../../../../lib/project-identity.ts");

const validate = (cwd) => POST(jsonReq("/api/cwd/validate", "POST", { cwd }));

test("validated cwd responses include server-resolved project identity", async (t) => {
  const cwd = makeTempDir(t, "pi-web-cwd-validate-");

  const response = await validate(cwd);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    success: true,
    cwd,
    projectRoot: cwd,
    projectKey: projectIdentityKey(cwd),
  });
});

test("absent directories and paths under a file return cwd-missing", async (t) => {
  const root = makeTempDir(t, "pi-web-cwd-missing-");
  const file = path.join(root, "file");
  await writeFile(file, "");
  for (const cwd of [path.join(root, "missing"), path.join(file, "child")]) {
    const response = await validate(cwd);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Directory does not exist: " + cwd, reason: "cwd-missing", cwd });
  }
  const notDirectory = await validate(file);
  assert.equal(notDirectory.status, 400);
  assert.deepEqual(await notDirectory.json(), { error: "Path is not a directory: " + file });
});

test("other stat failures do not signal cwd-missing", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-web-cwd-loop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "loop");
  await symlink(cwd, cwd);
  const response = await validate(cwd);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.match(body.error, /ELOOP/);
});
