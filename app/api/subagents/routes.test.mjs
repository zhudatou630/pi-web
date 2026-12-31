import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq, readJson } from "../../../lib/__fixtures__/test-helpers.mjs";
import test from "node:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = makeTempDir(test.after);
process.env.PI_CODING_AGENT_DIR = testAgentDir;

test.after(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const { GET, POST } = await jiti.import("./[id]/route.ts");

const { GET: getSettings, PUT: saveSettings } = await jiti.import("./settings/route.ts");
const { GET: getProfiles, PUT: putProfile, PATCH: patchProfile, DELETE: deleteProfile } = await jiti.import("./profiles/route.ts");
const { GET: getImports, POST: importProfiles } = await jiti.import("./profiles/import/route.ts");
const { allowFileRoot } = await jiti.import("@/lib/file-access.ts");
const { listAllSessions } = await jiti.import("@/lib/session-reader.ts");
const putSettings = (body, contentType = "application/json") => saveSettings(jsonReq("/api/subagents/settings", "PUT", body, { "content-type": contentType }));

const id = "subagent-route-test";
const context = { params: Promise.resolve({ id }) };

function request(body) {
  return jsonReq(`/api/subagents/${id}`, "POST", body);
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
      version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl",
      parentToolCallId: "tool-call", profile: "Explore", description: "Inspect", task: "Inspect files",
      runInBackground: true, createdAt: "2026-01-01T00:00:00.000Z",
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
  const tempAgentDir = makeTempDir(t, "pi-subagent-route-404-");
  process.env.PI_CODING_AGENT_DIR = tempAgentDir;
  globalThis.__piSessions = new Map();
  globalThis.__piSubagentRuns = new Map();
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
    globalThis.__piSubagentRuns = previousRuns;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const missingId = `missing-subagent-${Date.now()}`;
  const response = await GET(
    new Request(`http://localhost/api/subagents/${missingId}`),
    { params: Promise.resolve({ id: missingId }) },
  );
  assert.equal(response.status, 404);
});

test("settings route defaults on and persists both switch states", async () => {
  let response = await getSettings(new Request("http://localhost/api/subagents/settings"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: true, maxConcurrent: 10 });

  response = await putSettings({ enabled: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: true, maxConcurrent: 10 });
  assert.deepEqual(
    JSON.parse(await readFile(join(testAgentDir, "agents", "settings.json"), "utf8")),
    { version: 1, builtInEnabled: true },
  );

  response = await putSettings({ enabled: false });
  assert.deepEqual(await response.json(), { enabled: false, maxConcurrent: 10 });
});

test("settings route validates mutations", async () => {
  let response = await putSettings({ enabled: "yes" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "enabled must be a boolean" });

  response = await putSettings({ enabled: true }, "text/plain");
  assert.equal(response.status, 415);
  assert.deepEqual(await response.json(), { error: "Content-Type must be application/json" });

  response = await putSettings({ maxConcurrent: 0 });
  assert.equal(response.status, 400);
  response = await putSettings({ maxConcurrent: 2 });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.maxConcurrent, 2);
  assert.equal(typeof body.enabled, "boolean");
});

test("a project setting wins over the global default", async (t) => {
  const cwd = realpathSync(makeTempDir(t));
  allowFileRoot(cwd);
  await putSettings({ enabled: true });

  let response = await putSettings({ cwd, projectEnabled: false });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).project, { root: cwd, enabled: false, overridden: true });
  response = await getSettings(new Request(`http://localhost/api/subagents/settings?cwd=${encodeURIComponent(cwd)}`));
  assert.deepEqual((await response.json()).project, { root: cwd, enabled: false, overridden: true });

  response = await putSettings({ cwd, projectEnabled: true });
  assert.deepEqual((await response.json()).project, { root: cwd, enabled: true, overridden: false });

  // With the default off, this project can still switch sub-agents on for itself.
  await putSettings({ enabled: false });
  response = await putSettings({ cwd, projectEnabled: true });
  assert.deepEqual((await response.json()).project, { root: cwd, enabled: true, overridden: true });

  // A cwd outside the allowed roots is refused before anything is written.
  response = await putSettings({ cwd: "/", projectEnabled: false });
  assert.equal(response.status, 403);
});

function profile(overrides = {}) {
  return {
    name: "api-test-agent", displayName: "API test agent", description: "Used by route tests",
    systemPrompt: "Return a concise result.", tools: [], loadSkills: true, loadExtensions: true,
    inheritContext: false, runInBackground: true, enabled: true, ...overrides,
  };
}

const jsonRequest = (method, body) => jsonReq("/api/subagents/profiles", method, body);
const profiles = (cwd) => getProfiles(jsonReq(cwd ? `/api/subagents/profiles?${new URLSearchParams({ cwd })}` : "/api/subagents/profiles", "GET"));

test("profiles route reports trust without hiding unloaded project definitions", async (t) => {
  const cwd = makeTempDir(t);
  allowFileRoot(cwd);
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "explore.md"), "---\ndescription: Local\n---\nLocal prompt");
  const body = await (await profiles(cwd)).json();
  assert.equal(body.projectResourcesLoaded, false);
  assert.deepEqual(body.profiles.filter((p) => p.name === "explore").map((p) => p.scope).sort(), ["builtin", "project"]);
  new ProjectTrustStore(testAgentDir).set(cwd, true);
  assert.equal((await (await profiles(cwd)).json()).projectResourcesLoaded, true);
});

test("profiles route creates, lists, and deletes a project profile", async (t) => {
  const cwd = makeTempDir(t, "pi-web-subagent-route-");
  new ProjectTrustStore(testAgentDir).set(cwd, true);
  allowFileRoot(cwd);

  const putResponse = await putProfile(jsonRequest("PUT", { cwd, scope: "project", profile: profile() }));
  const putBody = await putResponse.json();
  assert.equal(putResponse.status, 200);
  assert.equal(putBody.profile.scope, "project");
  assert.deepEqual(putBody.profile.tools, []);
  assert.equal(putBody.profile.loadSkills, true);
  assert.equal(putBody.profile.loadExtensions, true);
  const source = await readFile(join(cwd, ".pi", "agents", "api-test-agent.md"), "utf8");
  assert.match(source, /tools: none/);
  assert.match(source, /load_skills: true/);
  assert.match(source, /load_extensions: true/);

  const getResponse = await profiles(cwd);
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  const listedProfile = getBody.profiles.find((item) => item.name === "api-test-agent");
  assert.deepEqual(listedProfile.tools, []);
  assert.equal(listedProfile.loadSkills, true);
  assert.equal(listedProfile.loadExtensions, true);

  assert.deepEqual(await readJson(await deleteProfile(jsonRequest("DELETE", { cwd, scope: "project", name: "api-test-agent" }))), [200, { ok: true }]);

  const afterDelete = await profiles(cwd);
  const afterDeleteBody = await afterDelete.json();
  assert.equal(afterDeleteBody.profiles.some((item) => item.name === "api-test-agent"), false);
});

test("profiles route keeps same-name global and project profiles independently editable", async (t) => {
  const cwd = makeTempDir(t, "pi-web-subagent-route-");
  new ProjectTrustStore(testAgentDir).set(cwd, true);
  allowFileRoot(cwd);

  let response = await putProfile(jsonRequest("PUT", {
    cwd,
    scope: "global",
    profile: profile({ description: "Global profile" }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).profile.scope, "global");
  assert.match(await readFile(join(testAgentDir, "agents", "api-test-agent.md"), "utf8"), /Global profile/);

  response = await putProfile(jsonRequest("PUT", {
    cwd,
    scope: "project",
    profile: profile({ description: "Project profile" }),
  }));
  assert.equal(response.status, 200);

  response = await profiles(cwd);
  const sources = (await response.json()).profiles
    .filter((item) => item.name === "api-test-agent")
    .sort((a, b) => a.scope.localeCompare(b.scope));
  assert.deepEqual(sources.map((item) => item.scope), ["global", "project"]);
  assert.deepEqual(sources.map((item) => item.description), ["Global profile", "Project profile"]);

  // The toggle targets the effective (project) file; the shadowed global file is untouched.
  response = await patchProfile(jsonRequest("PATCH", { cwd, name: "api-test-agent", enabled: false }));
  assert.equal(response.status, 200);
  response = await profiles(cwd);
  const toggledSources = (await response.json()).profiles.filter((item) => item.name === "api-test-agent");
  assert.equal(toggledSources.find((item) => item.scope === "project").enabled, false);
  assert.equal(toggledSources.find((item) => item.scope === "project").description, "Project profile");
  assert.equal(toggledSources.find((item) => item.scope === "project").loadSkills, true);
  assert.equal(toggledSources.find((item) => item.scope === "project").loadExtensions, true);
  assert.equal(toggledSources.find((item) => item.scope === "global").enabled, true);

  response = await deleteProfile(jsonRequest("DELETE", { cwd, scope: "project", name: "api-test-agent" }));
  assert.equal(response.status, 200);
  response = await profiles(cwd);
  assert.deepEqual(
    (await response.json()).profiles.filter((item) => item.name === "api-test-agent").map((item) => item.scope),
    ["global"],
  );

  response = await deleteProfile(jsonRequest("DELETE", { cwd, scope: "global", name: "api-test-agent" }));
  assert.equal(response.status, 200);
});

test("profiles route rejects missing paths, malformed profiles, and unsafe names", async (t) => {
  const cwd = makeTempDir(t, "pi-web-subagent-route-");
  allowFileRoot(cwd);

  let response = await profiles();
  assert.equal(response.status, 400);

  response = await putProfile(jsonRequest("PUT", { cwd, scope: "project" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "profile required" });

  response = await putProfile(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ name: "../escape" }) }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Agent name may contain only/);

  response = await putProfile(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ thinking: "extreme" }) }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Invalid thinking level/);

  response = await putProfile(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ tools: ["reed"] }) }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Unknown subagent tools: reed/);

  response = await putProfile(jsonRequest("PUT", { cwd, scope: "project", profile: profile({ extensionTools: "ext:mcp" }) }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /extensionTools must be an array of strings/);

  response = await deleteProfile(jsonRequest("DELETE", { cwd, scope: "project" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "name required" });

  response = await deleteProfile(jsonRequest("DELETE", { cwd, scope: "builtin", name: "Explore" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "scope must be global, workspace, or project" });

  response = await patchProfile(jsonRequest("PATCH", { cwd, name: "missing", enabled: false }));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Agent profile not found" });

  response = await patchProfile(jsonRequest("PATCH", { cwd, name: "api-test-agent" }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "enabled required" });
});

test("PATCH projectEnabled records project availability without touching the global file", async (t) => {
  const cwd = makeTempDir(t);
  new ProjectTrustStore(testAgentDir).set(cwd, true);
  allowFileRoot(cwd);

  let response = await putProfile(jsonRequest("PUT", { cwd, scope: "global", profile: profile({ name: "avail-agent" }) }));
  assert.equal(response.status, 200);
  const globalPath = join(testAgentDir, "agents", "avail-agent.md");
  const globalBefore = await readFile(globalPath, "utf8");

  response = await patchProfile(jsonRequest("PATCH", { cwd, name: "avail-agent", projectEnabled: false }));
  assert.equal(response.status, 200);
  const stubPath = join(cwd, ".pi", "agents", "avail-agent.md");
  assert.equal(await readFile(stubPath, "utf8"), "---\nenabled: false\n---\n");
  assert.equal(await readFile(globalPath, "utf8"), globalBefore);

  response = await patchProfile(jsonRequest("PATCH", { cwd, name: "avail-agent", projectEnabled: true }));
  assert.equal(response.status, 200);
  assert.equal(existsSync(stubPath), false);

  // The two switch semantics are mutually exclusive; a request carrying both is rejected.
  response = await patchProfile(jsonRequest("PATCH", { cwd, name: "avail-agent", enabled: true, projectEnabled: true }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /mutually exclusive/);
});

const url = (params) => new Request(`http://localhost/api/subagents/profiles/import?${new URLSearchParams(params)}`);
const post = (body) => importProfiles(jsonReq("/api/subagents/profiles/import", "POST", body));

/** A checkout the app "knows": it has a session with that cwd. */
async function knownProject(t, agents = {}) {
  const dir = makeTempDir(t);
  await mkdir(join(dir, ".pi", "agents"), { recursive: true });
  for (const [file, text] of Object.entries(agents)) await writeFile(join(dir, ".pi", "agents", file), text);
  const sessionDir = join(testAgentDir, "sessions", `--${dir.replace(/[^\w]/g, "-")}--`);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, `2026-01-01T00-00-00-000Z_${crypto.randomUUID()}.jsonl`), [
    { type: "session", version: 3, id: crypto.randomUUID(), timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    { type: "message", id: "aaaaaaaa", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1 } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  await listAllSessions({ force: true });
  return dir;
}

test("sources list other known projects that have agent files; anything else is refused", async (t) => {
  const cwd = makeTempDir(t);
  new ProjectTrustStore(testAgentDir).set(cwd, true);
  allowFileRoot(cwd);
  const withAgents = await knownProject(t, {
    "good.md": "---\ndescription: Imported\nowner: team\n---\nImported prompt.\n",
    "broken.md": "---\nbroken: [\n---\n",
  });
  await knownProject(t);
  const unknown = makeTempDir(t);
  await mkdir(join(unknown, ".pi", "agents"), { recursive: true });
  await writeFile(join(unknown, ".pi", "agents", "x.md"), "---\ndescription: X\n---\nX.\n");

  const sources = (await (await getImports(url({ cwd }))).json()).sources;
  assert.deepEqual(sources.map((source) => [source.dir, source.count]), [[withAgents, 2]]);

  // A folder with no session history, or the current project itself, cannot be a source.
  assert.equal((await getImports(url({ cwd, sourceDir: unknown }))).status, 403);
  assert.equal((await getImports(url({ cwd, sourceDir: cwd }))).status, 403);
  assert.equal((await post({ cwd, sourceDir: unknown, scope: "project", files: ["x.md"] })).status, 403);

  const preview = await getImports(url({ cwd, sourceDir: withAgents }));
  const { items } = await preview.json();
  assert.deepEqual(items.map((item) => item.file), ["broken.md", "good.md"]);
  assert.equal(items.find((item) => item.file === "good.md").error, undefined);
  assert.ok(items.find((item) => item.file === "broken.md").error);

  let response = await post({ cwd, sourceDir: withAgents, scope: "project", files: ["good.md", "broken.md"] });
  assert.equal(response.status, 200);
  const result = (await response.json()).result;
  assert.deepEqual(result.imported, ["good.md"]);
  assert.equal(result.skipped.length, 1);
  // Byte copy keeps frontmatter keys the app does not model.
  const text = await readFile(join(cwd, ".pi", "agents", "good.md"), "utf8");
  assert.match(text, /owner: team/);

  response = await post({ cwd, sourceDir: withAgents, scope: "project", files: ["good.md"] });
  const again = (await response.json()).result;
  assert.deepEqual(again.imported, []);
  assert.equal(again.skipped[0].reason, "Already exists");
});
