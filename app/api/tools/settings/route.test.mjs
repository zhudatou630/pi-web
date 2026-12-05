import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq, readJson } from "../../../../lib/__fixtures__/test-helpers.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";

const agentDir = makeTempDir(after, "pi-tool-settings-route-");
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const { GET, PUT } = await makeJiti(import.meta.url).import("./route.ts");
after(() => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
});
const request = (body, headers) => jsonReq("/api/tools/settings", "PUT", body, headers);

test("global built-in tools can be changed on every platform while retaining extension defaults", async () => {
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"], other: "keep" }));
  assert.deepEqual((await (await GET()).json()).builtinTools, ["read", "edit", "write", "bash"]);
  const response = await PUT(request({ builtinTools: ["read", "grep"] }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).builtinTools, ["read", "grep"]);
  const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  assert.equal(saved.other, "keep");
  assert.ok(saved.defaultTools.includes("+codemode"));
});

test("invalid and mixed tool mutations are refused without changing settings", async () => {
  const before = await readFile(join(agentDir, "settings.json"), "utf8");
  for (const [req, status, error] of [
    [request({}, { origin: "https://untrusted.example" }), 403, "Untrusted API request"],
    [request({}, { "content-type": "text/plain" }), 415, "Content-Type must be application/json"],
    [request("{"), 400, "Invalid JSON"],
  ]) assert.deepEqual(await readJson(await PUT(req)), [status, { error }]);
  for (const body of [null, [], {}, { builtinTools: ["extension"] }, { builtinTools: ["+read"] }, { builtinTools: "read" }, { builtinTools: [], enabled: true }]) {
    assert.equal((await PUT(request(body))).status, 400, JSON.stringify(body));
  }
  assert.equal(await readFile(join(agentDir, "settings.json"), "utf8"), before);
});
