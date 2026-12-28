import assert from "node:assert/strict";
import { makeJiti, makeTempDir, jsonReq, readJson, withAgentDir, writeJsonl } from "../../../lib/__fixtures__/test-helpers.mjs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// Every deletion keeps transcripts and sidebar/usage writes in temp storage.
const suiteAgentDir = makeTempDir(after, "pi-web-runtime-agent-");
const suiteSessionsDir = join(suiteAgentDir, "sessions");
await mkdir(suiteSessionsDir);
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = suiteAgentDir;
after(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});

const jiti = makeJiti(import.meta.url, { moduleCache: false });
const { DELETE: deleteSession, GET: getSessionDetail, PATCH: renameSession } = await jiti.import("./[id]/route.ts");
const { POST: autoName } = await jiti.import("./[id]/auto-name/route.ts");
const { GET: getSessionList } = await jiti.import("./route.ts");
const { GET: getSessionContext } = await jiti.import("./[id]/context/route.ts");
const { GET: getRunningSessions } = await jiti.import("../agent/running/route.ts");
const { GET: getSessionState } = await jiti.import("./[id]/state/route.ts");
const { GET: getAgentState, POST: postAgent } = await jiti.import("../agent/[id]/route.ts");
const { cacheSessionPath, openSessionForRead, invalidateSessionPathCache, invalidateSessionListCache } = await jiti.import("@/lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const params = (id) => ({ params: Promise.resolve({ id }) });
const request = (id, suffix = "") => new Request(`http://localhost/api/sessions/${id}${suffix}`);
const remove = (id) => deleteSession(new Request(request(id), { method: "DELETE" }), params(id));
const header = (cwd, id, parentSession) => ({
  type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd, ...(parentSession ? { parentSession } : {}),
});
const metadata = (id, parentSessionId, parentSessionPath) => ({
  type: "custom", customType: "pi-web:subagent", id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
  data: { version: 1, parentSessionId, parentSessionPath, profile: "Explore", description: "Inspect parser" },
});
function installRuntime(t, id, runtime, invalidate = false) {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[id, runtime]]);
  t.after(() => {
    globalThis.__piSessions = previous;
    if (invalidate) { invalidateSessionPathCache(id); invalidateSessionListCache(); }
  });
}

test("list versions expose idle session creation, rename and deletion to other windows", () => withAgentDir(async (dir) => {
  invalidateSessionListCache();
  let sessionId;
  try {
    const list = async () => {
      const response = await getSessionList(new Request("http://localhost/api/sessions"));
      assert.equal(response.status, 200);
      return response.json();
    };
    const initial = await list();
    assert.deepEqual(initial.sessions, []);

    const manager = SessionManager.create(dir);
    manager.appendMessage({ role: "user", content: "Cross-window search fixture", timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Already finished" }], timestamp: Date.now() });
    sessionId = manager.getSessionId();
    invalidateSessionListCache();
    const created = await list();
    assert.ok(created.sessionListVersion > initial.sessionListVersion);
    assert.equal(created.sessions[0].id, sessionId);
    assert.deepEqual(created.runningSessionIds, []);

    const context = { params: Promise.resolve({ id: sessionId }) };
    const url = `http://localhost/api/sessions/${sessionId}`;
    const renamed = await renameSession(jsonReq(url, "PATCH", { name: "Renamed elsewhere" }), context);
    assert.equal(renamed.status, 200);
    const poll = await (await getRunningSessions(new Request("http://localhost/api/agent/running"))).json();
    assert.deepEqual(poll.runningSessionIds, []);
    assert.ok(poll.sessionListVersion > created.sessionListVersion);
    const updated = await list();
    assert.equal(updated.sessionListVersion, poll.sessionListVersion);
    assert.equal(updated.sessions[0].name, "Renamed elsewhere");
    assert.equal((await list()).sessionListVersion, poll.sessionListVersion, "reads must not create a refresh loop");

    assert.equal((await deleteSession(new Request(url, { method: "DELETE" }), context)).status, 200);
    const deleted = await list();
    assert.ok(deleted.sessionListVersion > updated.sessionListVersion);
    assert.deepEqual(deleted.sessions, []);
    assert.equal((await (await getRunningSessions(new Request("http://localhost/api/agent/running"))).json()).sessionListVersion, deleted.sessionListVersion);
  } finally {
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
  }
}));

test("forced cold detail reuses an unchanged parse and sees external appends", async () => {
  const manager = SessionManager.create(suiteAgentDir, suiteSessionsDir);
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "first" }], timestamp: Date.now() });
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  const get = () => getSessionDetail(new Request(`http://localhost/api/sessions/${id}?force=1`), { params: Promise.resolve({ id }) });
  const parsed = openSessionForRead(path);
  assert.equal((await get()).status, 200);
  assert.equal(openSessionForRead(path), parsed);
  manager.appendMessage({ role: "user", content: "external", timestamp: Date.now() });
  assert.equal((await (await get()).json()).context.messages.at(-1).content, "external");
});

test("a write command rebuilds an idle runtime another process wrote past; reads and huge own tails keep it", async (t) => {
  const manager = SessionManager.create(suiteAgentDir, suiteSessionsDir);
  manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  t.after(async () => {
    await globalThis.__piSessions?.get(id)?.shutdown();
    invalidateSessionPathCache(id);
    invalidateSessionListCache();
  });
  const send = async (body) => {
    const response = await postAgent(jsonReq(`/api/agent/${id}`, "POST", body), params(id));
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    return globalThis.__piSessions.get(id);
  };
  const entries = async () => (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

  const first = await send({ type: "set_session_name", name: "one" });
  // Its own newest entry outgrows the 64 KB tail probe: nothing external happened.
  first.inner.sessionManager.appendMessage({ role: "user", content: "x".repeat(200_000), timestamp: Date.now() });
  assert.equal(await send({ type: "set_auto_retry", enabled: true }), first);

  const external = SessionManager.open(path);
  for (const text of ["from the CLI", "y".repeat(200_000)]) {
    const live = globalThis.__piSessions.get(id);
    const cli = external.getEntries().length ? SessionManager.open(path) : external;
    const cliEntry = cli.appendMessage({ role: "user", content: text, timestamp: Date.now() });
    assert.equal(await send({ type: "get_tools" }), live, "a read keeps the runtime");
    const rebuilt = await send({ type: "set_session_name", name: `after ${text.length}` });
    assert.notEqual(rebuilt, live);
    assert.equal(live.isAlive(), false);
    const written = await entries();
    const parents = new Map(written.map((entry) => [entry.id, entry.parentId]));
    let cursor = written.at(-1).id;
    while (cursor && cursor !== cliEntry) cursor = parents.get(cursor);
    assert.equal(cursor, cliEntry, "the write continues from the CLI's entry");
  }
});

test("renaming a session another process appended to keeps that entry on the branch", async (t) => {
  const manager = SessionManager.create(suiteAgentDir, suiteSessionsDir);
  manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  t.after(async () => {
    await globalThis.__piSessions?.get(id)?.shutdown();
    invalidateSessionPathCache(id);
    invalidateSessionListCache();
  });
  const rename = async (name) => {
    const response = await renameSession(jsonReq(`/api/sessions/${id}`, "PATCH", { name }), params(id));
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  };

  await postAgent(jsonReq(`/api/agent/${id}`, "POST", { type: "set_session_name", name: "live" }), params(id));
  const live = globalThis.__piSessions.get(id);
  await rename("unchanged file");
  assert.equal(live.isAlive(), true, "an up-to-date runtime is renamed in place");

  const cliEntry = SessionManager.open(path).appendMessage({ role: "user", content: "from the CLI", timestamp: Date.now() });
  await rename("after CLI");
  assert.equal(live.isAlive(), false);
  const reopened = SessionManager.open(path);
  assert.equal(reopened.getSessionName(), "after CLI");
  assert.ok(reopened.getBranch().some((entry) => entry.id === cliEntry), "the CLI's entry stays on the active branch");
});

test("probing past a long newest entry widens the tail window instead of reading the whole file", async (t) => {
  const manager = SessionManager.create(suiteAgentDir, suiteSessionsDir);
  manager.appendMessage({ role: "user", content: "x".repeat(8 * 1024 * 1024), timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "y".repeat(200_000) }], timestamp: Date.now() });
  const id = manager.getSessionId();
  const runtime = {
    sessionFile: manager.getSessionFile(), isAlive: () => true, isRunning: () => false,
    isBusyForFileMutation: () => false, destroy: () => assert.fail("nothing external was written"),
    inner: { sessionManager: manager }, send: async () => null,
  };
  installRuntime(t, id, runtime);
  // Each probe allocates exactly the window it reads.
  const windows = t.mock.method(Buffer, "allocUnsafe");
  assert.equal((await postAgent(jsonReq(`/api/agent/${id}`, "POST", { type: "set_auto_retry", enabled: true }), params(id))).status, 200);
  const sizes = windows.mock.calls.map((call) => call.arguments[0]).filter((size) => size >= 64 * 1024);
  assert.deepEqual(sizes, [64 * 1024, 256 * 1024]);
});

test("auto-name keeps a title the CLI set while the model was working", async (t) => {
  for (const cliTitle of [undefined, "Named in the CLI"]) {
    const manager = SessionManager.create(suiteAgentDir, suiteSessionsDir);
    manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "answer" }], timestamp: Date.now() });
    const id = manager.getSessionId();
    const path = manager.getSessionFile();
    cacheSessionPath(id, path);
    t.after(async () => {
      await globalThis.__piSessions?.get(id)?.shutdown();
      invalidateSessionPathCache(id);
      invalidateSessionListCache();
    });
    await postAgent(jsonReq(`/api/agent/${id}`, "POST", { type: "set_auto_retry", enabled: true }), params(id));
    const { agent } = globalThis.__piSessions.get(id).inner;
    agent.streamFunction = () => {
      if (cliTitle) SessionManager.open(path).appendSessionInfo(cliTitle);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: {
        role: "assistant", content: [{ type: "text", text: "Generated title" }], stopReason: "stop", timestamp: Date.now(),
      } }));
      return stream;
    };

    const response = await autoName(new Request("http://localhost", { method: "POST" }), params(id));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.title, cliTitle ?? "Generated title");
    assert.equal(SessionManager.open(path).getSessionName(), cliTitle ?? "Generated title");
  }
});

test("large session reads leave compression to Next even when the client accepts gzip", async (t) => {
  const dir = await mkdtemp(join(suiteSessionsDir, "compression-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    invalidateSessionPathCache();
    invalidateSessionListCache();
  });
  const content = "Large session message ".repeat(100);
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const manager = SessionManager.create(dir, dir);
    manager.appendMessage({ role: "user", content, timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fixture reply" }], timestamp: Date.now() });
    ids.push(manager.getSessionId());
  }
  invalidateSessionListCache();
  const [id] = ids;
  const request = (path) => new Request(`http://localhost/api/sessions${path}`, { headers: { "Accept-Encoding": "gzip" } });
  const params = { params: Promise.resolve({ id }) };
  for (const [name, response] of [
    ["list", await getSessionList(request(""))],
    ["detail", await getSessionDetail(request(`/${id}`), params)],
    ["context", await getSessionContext(request(`/${id}/context`), params)],
  ]) {
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("Content-Encoding"), null, name);
    const text = await response.text();
    assert.ok(Buffer.byteLength(text) > 1024, name);
    const data = JSON.parse(text);
    if (name === "list") assert.deepEqual(data.sessions.map((session) => session.id).sort(), ids.sort());
    else assert.equal(data.context.messages[0].content, content);
  }
});

test("both state GET endpoints omit only the system prompt when explicitly opted out", async (t) => {
  const id = "status-without-prompt";
  const registry = globalThis.__piSessions;
  const state = {
    systemPrompt: "Large project instructions\n".repeat(12_000),
    isStreaming: true, isPromptRunning: true, isCompacting: false,
    queuedMessages: { steering: [], followUp: ["continue"] },
    contextUsage: { tokens: 42, contextWindow: 1000, percent: 4.2 },
  };
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    send: async (command) => {
      assert.deepEqual(command, { type: "get_state" });
      return { ...state };
    },
  }]]);
  t.after(() => { globalThis.__piSessions = registry; });
  for (const [route, path] of [[getAgentState, `/api/agent/${id}`], [getSessionState, `/api/sessions/${id}/state`]]) {
    const read = (query) => route(new Request(`http://localhost${path}${query}`), { params: Promise.resolve({ id }) });
    assert.deepEqual(await readJson(await read("")), [200, { running: true, state }]);
    const small = await read("?systemPrompt=0");
    assert.equal(small.status, 200);
    const text = await small.text();
    const rest = { ...state };
    delete rest.systemPrompt;
    assert.deepEqual(JSON.parse(text), { running: true, state: rest });
    assert.ok(text.length < 1_000, "large prompt is not serialized");
    for (const query of ["?systemPrompt=1", "?systemPrompt=false", ""]) {
      assert.deepEqual(await (await read(query)).json(), { running: true, state }, "full reads remain the default");
    }
  }
});

test("deleting an intermediate subagent reparents both relation representations", async (t) => {
  const dir = await mkdtemp(join(suiteSessionsDir, "pi-web-delete-reparent-"));
  const grandparentPath = join(dir, "grandparent.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childPath = join(dir, "child.jsonl");
  const parentId = "delete-reparent-parent";
  writeJsonl(grandparentPath, [header(dir, "delete-reparent-grandparent")]);
  writeJsonl(parentPath, [header(dir, parentId, grandparentPath)]);
  writeJsonl(childPath, [header(dir, "delete-reparent-child", parentPath), metadata("meta", parentId, parentPath)]);
  cacheSessionPath(parentId, parentPath);
  t.after(async () => {
    invalidateSessionPathCache(parentId);
    await rm(dir, { recursive: true, force: true });
  });

  const response = await remove(parentId);

  assert.equal(response.status, 200);
  await assert.rejects(readFile(parentPath), { code: "ENOENT" });
  const [childHeaderLine, childMetadataLine] = (await readFile(childPath, "utf8")).trim().split("\n");
  assert.equal(JSON.parse(childHeaderLine).parentSession, grandparentPath);
  assert.deepEqual(JSON.parse(childMetadataLine).data, {
    version: 1, parentSessionId: "delete-reparent-grandparent", parentSessionPath: grandparentPath,
    profile: "Explore", description: "Inspect parser",
  });
});

test("deleting a root session cascades its persisted subagent family", async (t) => {
  const dir = await mkdtemp(join(suiteSessionsDir, "pi-web-delete-subagents-"));
  const rootPath = join(dir, "root.jsonl");
  const childPath = join(dir, "child.jsonl");
  const nestedPath = join(dir, "nested.jsonl");
  const forkPath = join(dir, "fork.jsonl");
  const forkSubagentPath = join(dir, "fork-subagent.jsonl");
  const rootId = "delete-subagent-root";
  writeJsonl(rootPath, [header(dir, rootId)]);
  for (const [file, id, parentId, parentPath] of [
    [childPath, "delete-subagent-child", rootId, rootPath],
    [nestedPath, "delete-subagent-nested", "delete-subagent-child", childPath],
    [forkSubagentPath, "delete-root-fork-subagent", "delete-root-fork", forkPath],
  ]) writeJsonl(file, [header(dir, id, parentPath), metadata(`meta-${parentId}`, parentId, parentPath)]);
  writeJsonl(forkPath, [header(dir, "delete-root-fork", rootPath)]);
  cacheSessionPath(rootId, rootPath);
  t.after(async () => {
    invalidateSessionPathCache(rootId);
    await rm(dir, { recursive: true, force: true });
  });

  const response = await remove(rootId);

  assert.equal(response.status, 200);
  await Promise.all([
    assert.rejects(readFile(rootPath), { code: "ENOENT" }),
    assert.rejects(readFile(childPath), { code: "ENOENT" }),
    assert.rejects(readFile(nestedPath), { code: "ENOENT" }),
  ]);
  assert.equal(JSON.parse((await readFile(forkPath, "utf8")).trim()).parentSession, undefined);
  assert.equal(JSON.parse((await readFile(forkSubagentPath, "utf8")).split("\n")[0]).parentSession, forkPath);
});

test("deleting a busy session returns conflict without touching its file", async (t) => {
  const dir = await mkdtemp(join(suiteSessionsDir, "pi-web-delete-busy-"));
  const filePath = join(dir, "busy.jsonl");
  const id = "delete-busy-session";
  writeJsonl(filePath, [header(dir, id)]);
  cacheSessionPath(id, filePath);
  installRuntime(t, id, { isBusyForFileMutation: () => true }, true);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const response = await remove(id);

  assert.equal(response.status, 409);
  assert.match(await readFile(filePath, "utf8"), new RegExp(id));
});

test("live detail and state routes work without a persisted JSONL file", async (t) => {
  const id = "live-route-test";
  const timestamp = "2026-08-12T01:02:03.000Z";
  const entry = {
    type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "hello live" },
  };
  const sessionManager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp", timestamp }),
    getEntries: () => [entry],
    getSessionId: () => id,
    getLeafId: () => entry.id,
    getTree: () => [],
    getSessionName: () => undefined,
    getSessionFile: () => `/tmp/pi-web-live-route-not-persisted-${process.pid}.jsonl`,
  };
  installRuntime(t, id, {
    isAlive: () => true, isRunning: () => true, inner: { sessionManager },
    sessionFile: sessionManager.getSessionFile(), sessionId: id, cwd: "/tmp",
    send: async () => ({ isStreaming: true }),
  });

  const detailResponse = await getSessionDetail(request(id), params(id));
  const detail = await detailResponse.json();
  assert.equal(detailResponse.status, 200);
  assert.equal(detail.info.transient, true);
  assert.equal(detail.info.projectRoot, "/tmp");
  assert.equal(typeof detail.info.projectKey, "string");
  assert.deepEqual(detail.context.messages.map((message) => message.content), ["hello live"]);
  assert.equal(detail.info.firstMessage, "hello live");
  entry.message = { role: "user", content: [{ type: "image", data: "aW1n", mimeType: "image/png" }] };
  assert.equal((await (await getSessionDetail(request(id), params(id))).json()).info.firstMessage, "(no messages)");
  assert.deepEqual(await readJson(await getSessionState(request(id, "/state"), params(id))), [200, { running: true, state: { isStreaming: true } }]);
});

test("deletes an unpersisted runtime session without a JSONL file", async (t) => {
  const id = "live-unpersisted-delete";
  let shutdowns = 0;
  installRuntime(t, id, {
    sessionFile: join(suiteSessionsDir, `pi-web-unpersisted-${process.pid}.jsonl`),
    isBusyForFileMutation: () => false,
    shutdown: async () => { shutdowns += 1; },
  }, true);

  const response = await remove(id);

  assert.equal(response.status, 200);
  assert.equal(shutdowns, 1);
});

test("runtime-only deletion removes a transcript persisted during shutdown", async (t) => {
  const id = "saved-on-shutdown";
  const filePath = join(suiteSessionsDir, `${id}.jsonl`);
  installRuntime(t, id, {
    sessionFile: filePath,
    isRunning: () => false,
    isBusyForFileMutation: () => false,
    shutdown: async () => writeFile(filePath, `${JSON.stringify({ type: "session", id, cwd: suiteSessionsDir })}\n`),
  }, true);
  assert.deepEqual(await readJson(await remove(id)), [200, { ok: true, deletedSessionIds: [id] }]);
  await assert.rejects(readFile(filePath), { code: "ENOENT" });
});

test("a running runtime-only session cannot be deleted", async (t) => {
  const id = "running-unpersisted";
  installRuntime(t, id, {
    isRunning: () => true,
    shutdown: async () => assert.fail("running session must not shut down"),
  });
  const response = await remove(id);
  assert.equal(response.status, 409);
});

test("does not treat a missing file as deleted when no runtime session exists", async (t) => {
  const dir = await mkdtemp(join(suiteSessionsDir, "pi-web-missing-delete-"));
  const id = "missing-on-disk";
  const filePath = join(dir, `${id}.jsonl`);
  cacheSessionPath(id, filePath);
  t.after(async () => {
    invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  const response = await remove(id);

  assert.equal(response.status, 404);
});
