import assert from "node:assert/strict";
import { makeJiti, jsonReq } from "../../lib/__fixtures__/test-helpers.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const models = await jiti.import("./models/route.ts");
const agent = await jiti.import("./agent/[id]/route.ts");
const newAgent = await jiti.import("./agent/new/route.ts");
const terminal = await jiti.import("./terminal/route.ts");

test("missing-cwd responses survive independently bundled routes", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-missing-cwd-"));
  await rm(cwd, { recursive: true });
  const previous = globalThis.__piSessions;
  const previousRoots = globalThis.__piAllowedRootsCache;
  globalThis.__piAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Infinity };
  // Plain fields deliberately avoid any shared error constructor.
  globalThis.__piSessions = new Map([["missing-cwd", {
    isAlive: () => true,
    isClosing: () => false,
    inner: { sessionManager: { getEntries: () => [] } },
    send: async () => { throw Object.assign(new Error("Gone"), { reason: "cwd-missing", cwd }); },
  }]]);
  t.after(() => {
    globalThis.__piSessions = previous;
    globalThis.__piAllowedRootsCache = previousRoots;
  });
  const responses = [
    await models.GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`)),
    await newAgent.POST(jsonReq("/api/agent/new", "POST", { cwd, type: "prompt" })),
    await agent.POST(jsonReq("/api/agent/missing-cwd", "POST", { type: "prompt", message: "hello" }), { params: Promise.resolve({ id: "missing-cwd" }) }),
    await terminal.POST(jsonReq("/api/terminal", "POST", { cwd })),
  ];
  for (const response of responses) {
    assert.equal(response.ok, false);
    const body = await response.json();
    assert.equal(body.reason, "cwd-missing", JSON.stringify(body));
    assert.equal(body.cwd, cwd);
  }
});
