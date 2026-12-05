import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, POST } = await jiti.import("./[id]/route.ts");

const id = "subagent-route-test";
const context = { params: Promise.resolve({ id }) };

function request(body) {
  return new Request(`http://localhost/api/subagents/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function installRunningSubagent(t) {
  const previousRegistry = globalThis.__piSessions;
  const previousRuns = globalThis.__piSubagentRuns;
  let running = true;
  const steered = [];
  let aborts = 0;
  let steerError;
  const entries = [{
    type: "custom",
    customType: "pi-web:subagent",
    id: "meta",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    data: {
      version: 1,
      parentSessionId: "parent",
      parentSessionPath: "/tmp/parent.jsonl",
      parentToolCallId: "tool-call",
      profile: "Explore",
      description: "Inspect",
      task: "Inspect files",
      runInBackground: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }];
  globalThis.__piSubagentRuns = new Map();
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => running,
    sessionFile: `/tmp/${id}.jsonl`,
    inner: {
      sessionManager: { getEntries: () => entries },
      steer: async (message) => {
        if (steerError) throw steerError;
        steered.push(message);
      },
      abort: async () => { aborts += 1; },
    },
  }]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    globalThis.__piSubagentRuns = previousRuns;
  });
  return {
    steered,
    get aborts() { return aborts; },
    stop() { running = false; },
    failSteering(error) { steerError = error; },
  };
}

test("subagent route reads live state and accepts steer and abort actions", async (t) => {
  const state = installRunningSubagent(t);

  const getResponse = await GET(new Request(`http://localhost/api/subagents/${id}`), context);
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  assert.equal(getBody.run.status, "running");
  assert.equal(getBody.run.profile, "Explore");

  const steerResponse = await POST(request({ action: "steer", message: "  focus on tests  " }), context);
  assert.equal(steerResponse.status, 200);
  assert.deepEqual(state.steered, ["focus on tests"]);

  const abortResponse = await POST(request({ action: "abort" }), context);
  assert.equal(abortResponse.status, 200);
  assert.equal(state.aborts, 1);
});

test("subagent route validates actions and rejects commands after completion", async (t) => {
  const state = installRunningSubagent(t);

  let response = await POST(request({ action: "steer", message: "  " }), context);
  assert.equal(response.status, 400);
  response = await POST(request({ action: "unknown" }), context);
  assert.equal(response.status, 400);

  response = await POST(new Request(request({}).url, { method: "POST", body: "{" }), context);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Request body must be JSON" });

  state.failSteering(Object.assign(new Error("Upstream worker is not running"), { status: 409 }));
  response = await POST(request({ action: "steer", message: "continue" }), context);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Upstream worker is not running" });

  state.stop();
  response = await POST(request({ action: "abort" }), context);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /not running/);
});

test("subagent GET returns 404 for an unknown session", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  const previousRuns = globalThis.__piSubagentRuns;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const tempAgentDir = mkdtempSync(join(tmpdir(), "pi-subagent-route-404-"));
  process.env.PI_CODING_AGENT_DIR = tempAgentDir;
  globalThis.__piSessions = new Map();
  globalThis.__piSubagentRuns = new Map();
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    globalThis.__piSubagentRuns = previousRuns;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(tempAgentDir, { recursive: true, force: true });
  });

  const missingId = `missing-subagent-${Date.now()}`;
  const response = await GET(
    new Request(`http://localhost/api/subagents/${missingId}`),
    { params: Promise.resolve({ id: missingId }) },
  );
  assert.equal(response.status, 404);
});
