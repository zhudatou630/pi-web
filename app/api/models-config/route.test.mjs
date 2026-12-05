import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq } from "../../../lib/__fixtures__/test-helpers.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";

const dir = makeTempDir(after, "pi-web-models-route-");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});
const { PUT } = await makeJiti(import.meta.url).import("./route.ts");
const put = (config) => PUT(jsonReq("/api/models-config", "PUT", config));

test("save names an invalid provider with 400 and keeps the original file until repaired or deleted", async () => {
  const modelsPath = join(dir, "models.json");
  const original = JSON.stringify({ providers: { good: { headers: {} } } });
  await writeFile(modelsPath, original);
  for (const entry of [{ api: "openai-completions" }, { models: [{ id: " " }] }, { oauth: "radius" }]) {
    const response = await put({ providers: { good: { headers: {} }, unfinished: entry } });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Provider unfinished/);
    assert.equal(await readFile(modelsPath, "utf8"), original);
  }
  assert.equal((await put({ providers: { good: { headers: {} } } })).status, 200);
  assert.equal((await put({ providers: { unfinished: { baseUrl: "https://example.test" } } })).status, 200);
});
