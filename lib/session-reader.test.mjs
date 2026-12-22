import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, openSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";
import { mkdtemp, rm, readFile, writeFile, appendFile } from "node:fs/promises";

const TS = "2026-01-01T00:00:00.000Z";
const mkEntry = (id, parentId, timestamp, message) => ({ type: "message", id, parentId, timestamp, message });
const jsonl = (entries) => entries.map((entry) => JSON.stringify(entry) + "\n").join("");
const writeSession = (path, entries) => writeFileSync(path, jsonl(entries));

const compactionEntry = (id, parentId, timestamp, summary, firstKeptEntryId, tokensBefore) =>
  ({ type: "compaction", id, parentId, timestamp, summary, firstKeptEntryId, tokensBefore });

const sessionHeader = (id, cwd) => ({ type: "session", version: 3, id, timestamp: TS, cwd });

const jiti = createJiti(import.meta.url);
const { sessionPathKey } = await jiti.import("./paths.ts");
const {
  listAllSessions,
  mergeSessionLists,
  buildSessionContext,
  cacheSessionPath,
  invalidateSessionListCache,
  getSessionListVersion,
  invalidateSessionPathCache,
  readSessionHeader,
  resolveSessionIdByPath,
  resolveSessionPath,
  openSessionForRead,
  takeCachedSessionForRpc,
  getSessionEntries, sliceActiveBranch,
} = await jiti.import("./session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const scanner = await jiti.import("./session-list-scanner.ts");
// Jiti caches imported bindings, so keep one dispatch function for all mocks.
let listSessions = scanner.listSessionsIncremental;
scanner.listSessionsIncremental = (...args) => listSessions(...args);

function resetSessionListState() {
  globalThis.__piSessionListCache = undefined;
  globalThis.__piSessionListPromise = undefined;
  globalThis.__piSessionListPromiseGeneration = undefined;
  globalThis.__piSessionListGeneration = 0;
}

function resetSessionPathState() {
  globalThis.__piSessionPathCache = undefined;
  globalThis.__piPathToSessionIdCache = undefined;
}

function setTestAgentDir(t, agentDir) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  resetSessionListState();
  resetSessionPathState();
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    resetSessionListState();
    resetSessionPathState();
    rmSync(agentDir, { recursive: true, force: true });
  });
}

const userEntry = (id, parentId, content, timestamp = TS) => mkEntry(id, parentId, timestamp, { role: "user", content });
const assistantEntry = (id, parentId, text, timestamp = TS) => mkEntry(id, parentId, timestamp, {
  role: "assistant", provider: "test", model: "test-model", content: [{ type: "text", text }],
});

test("renders history and compaction in chronological order with aligned entry IDs", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    compactionEntry("cmp", "u2", "2026-01-01T00:00:03.000Z", "old exchange summary", "u2", 123),
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.customType, message.content]),
    [
      ["user", undefined, "old user request"],
      ["assistant", undefined, [{ type: "text", text: "old assistant answer" }]],
      ["user", undefined, "kept user request"],
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "after compaction"],
    ],
  );
});

test("hides transcript system and usage entries from chat history", () => {
  const entries = [
    userEntry("u1", null, "hello"),
    {
      type: "message", id: "s1", parentId: "u1", timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "system", content: "internal prompt", timestamp: 1 },
    },
    {
      type: "usage", id: "usage1", parentId: "s1", timestamp: "2026-01-01T00:00:02.000Z", kind: "cache_warm",
      provider: "test", model: "test-model",
      usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
    assistantEntry("a1", "usage1", "done"),
  ];

  const context = buildSessionContext(entries, "a1");
  assert.deepEqual(context.entryIds, ["u1", "a1"]);
  assert.deepEqual(context.messages.map((message) => message.role), ["user", "assistant"]);
});

test("uses the latest explicit model change instead of assistant response metadata", () => {
  const entries = [
    {
      type: "model_change", id: "model", parentId: null,
      provider: "gateway", modelId: "claude-sonnet-5", timestamp: "2026-01-01T00:00:00.000Z",
    },
    userEntry("user", "model", "hello"),
    {
      ...assistantEntry("assistant", "user", "hello"),
      message: {
        role: "assistant", provider: "gateway", model: "anthropic/claude-sonnet-5",
        content: [{ type: "text", text: "hello" }],
      },
    },
  ];

  assert.deepEqual(buildSessionContext(entries).model, { provider: "gateway", modelId: "claude-sonnet-5", });
});

test("preserves earlier history and every compaction on the active path", () => {
  const entries = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    compactionEntry("cmp1", "u2", "2026-01-01T00:00:03.000Z", "first summary", "u2", 100),
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    compactionEntry("cmp2", "u3", "2026-01-01T00:00:06.000Z", "latest summary", "a2", 200),
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp1", "a2", "u3", "cmp2", "a3"]);
  assert.deepEqual(context.messages.filter((message) => message.role === "custom").map((message) => message.content), ["first summary", "latest summary"]);
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    compactionEntry("cmp", "u2", "2026-01-01T00:00:03.000Z", "main branch summary", "u2", 100),
    userEntry("alt", "a1", "alternate branch"),
  ];

  for (const options of [{}, { tail: 50 }]) {
    const context = buildSessionContext(entries, "alt", options);
    assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
    assert.equal(context.messages.some((message) => message.role === "custom"), false);
  }
});

test("returns an empty context for a null leaf", () => {
  for (const options of [{}, { tail: 50 }]) {
    const context = buildSessionContext([ userEntry("u1", null, "not active"), ], null, options);

    assert.deepEqual(context.messages, []);
    assert.deepEqual(context.entryIds, []);
    assert.equal(context.oldestEntryId, null);
    assert.equal(context.hasMore, false);
  }
});

test("defers historical thinking without changing live-session content", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "thinking", thinking: "large reasoning\nFull reasoning remains deferred." },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  // The display drops the empty block, so the deferred one carries its persisted index for the lazy load.
  const deferred = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(deferred.messages[1].content[1], {
    type: "thinking",
    thinking: "large reasoning",
    deferred: true,
    sourceIndex: 1,
  });

  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[1].thinking, "large reasoning\nFull reasoning remains deferred.");
});

test("does not defer empty historical thinking blocks", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [{ type: "thinking", thinking: "" }, { type: "text", text: "answer" }],
      },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(context.messages[1].content[0], { type: "thinking", thinking: "" });
});

test("defers only base64 images from historical tool results", () => {
  const userImage = { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJDRA==" } };
  const toolImage = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" } };
  const toolUrlImage = { type: "image", source: { type: "url", url: "https://example.com/result.png" } };
  const flatToolImage = { type: "image", data: "QUJDRA==", mimeType: "image/png" };
  const unsupportedToolImage = { type: "image", data: "QQ==", mimeType: "image/tiff" };
  const entries = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message", id: "tr1", parentId: "a1", timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [{ type: "text", text: "Read image file" }, toolImage, flatToolImage, toolUrlImage, unsupportedToolImage],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferToolResultImages: true, sessionId: "session-1", });
  assert.deepEqual(deferred.messages[0].content[1], {
    type: "image",
    source: {
      type: "url",
      media_type: userImage.source?.media_type ?? userImage.mimeType,
      url: "/api/sessions/session-1/entries/u1/tool-result-image?blockIndex=1",
    },
  });
  assert.deepEqual(deferred.messages[2].content[0], { type: "text", text: "Read image file" });
  assert.deepEqual(deferred.messages[2].content[1], {
    type: "image",
    source: {
      type: "url",
      media_type: "image/jpeg",
      url: "/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=1",
    },
  });
  assert.deepEqual(deferred.messages[2].content[2], {
    type: "image",
    source: {
      type: "url",
      media_type: "image/png",
      url: "/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=2",
    },
  });
  assert.deepEqual(deferred.messages[2].content[3], toolUrlImage);
  assert.match(deferred.messages[2].content[4].text, /1 tool result image omitted.*image\/tiff.*~1 bytes/);

  const boundedFallback = buildSessionContext(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(boundedFallback.messages[0].content[1], userImage, "user images are never dropped");
  assert.deepEqual(boundedFallback.messages[2].content[1], toolUrlImage);
  assert.match(boundedFallback.messages[2].content[2].text, /3 tool result images omitted.*image\/jpeg, image\/png, image\/tiff.*~9 bytes/);

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages[2].content[1], toolImage);
  assert.deepEqual(full.messages[2].content[2], flatToolImage);
  assert.deepEqual(full.messages[2].content[3], toolUrlImage);
  assert.deepEqual(full.messages[2].content[4], unsupportedToolImage);
});

test("preserves hidden custom messages so the UI can render them collapsed", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message", id: "c1", parentId: "u1", timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug", content: "hidden extension payload", display: false, details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("attaches assistant completedAt from the jsonl entry without rewriting start time", () => {
  const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const entries = [
    userEntry("u1", null, "go"),
    {
      type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:08.000Z",
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        timestamp: startedAt,
        content: [{ type: "thinking", thinking: "plan" }],
      },
    },
  ];

  const context = buildSessionContext(entries);
  assert.equal(context.messages[1].role, "assistant");
  assert.equal(context.messages[1].timestamp, startedAt);
  assert.equal(context.messages[1].completedAt, Date.parse("2026-01-01T00:00:08.000Z"));
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries = [
    userEntry("u1", null, "start"),
    compactionEntry("cmp", "u1", "1970-01-01T00:00:00.000Z", "epoch summary", "u1", 10),
  ];

  const context = buildSessionContext(entries);

  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "compaction");
  assert.equal(context.messages[1].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", (t) => {
  const dir = makeTempDir(t, "pi-web-header-");
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeSession(filePath, [{ ...sessionHeader("session", dir), parentSession }, userEntry("u1", null, "message")]);

  assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
});

test("returns null for malformed or unbounded session headers", (t) => {
  const dir = makeTempDir(t, "pi-web-header-invalid-");
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));

  assert.equal(readSessionHeader(malformedPath), null);
  assert.equal(readSessionHeader(oversizedPath), null);
});

test("session listing folds a child's model and thinking incrementally without opening whole files via SessionManager", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-settings-"));
  setTestAgentDir(t, dir);
  scanner.resetSessionScanIndexForTests();
  const projDir = join(dir, "sessions", "project");
  mkdirSync(projDir, { recursive: true });
  const filePath = join(projDir, "child.jsonl");
  const childId = "branch-relation-child";
  const parentPath = join(projDir, "parent.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: childId, timestamp, cwd: dir, parentSession: parentPath },
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: parentPath, profile: "Explore", description: "Inspect parser" },
    },
    { type: "model_change", id: "model", parentId: "meta", timestamp, provider: "gateway", modelId: "selected-model" },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp, thinkingLevel: "high" },
    { type: "custom", id: "large", parentId: "thinking", timestamp, customType: "padding", data: "x".repeat(512 * 1024) },
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "large", timestamp,
      data: { version: 1, status: "completed", completedAt: timestamp, result: "Parser inspected." },
    },
  ];
  writeSession(filePath, entries);
  const originalOpen = SessionManager.open;
  let fullOpens = 0;
  SessionManager.open = (...args) => { fullOpens += 1; return originalOpen(...args); };
  t.after(() => { SessionManager.open = originalOpen; scanner.resetSessionScanIndexForTests(); });

  const [session] = await listAllSessions({ force: true });
  assert.deepEqual(session.relation, {
    kind: "subagent", parentSessionId: "parent-id", profile: "Explore", description: "Inspect parser",
    status: "completed", model: { provider: "gateway", id: "selected-model" }, thinkingLevel: "high",
  });
  assert.equal(fullOpens, 0, "a cold list build never calls SessionManager.open on child files");

  // A later change lands in the resumed tail and wins; the response names the model actually used.
  appendFileSync(filePath, [
    { type: "thinking_level_change", id: "new-thinking", parentId: "result", timestamp, thinkingLevel: "xhigh" },
    { ...assistantEntry("answer", "new-thinking", "Done."), message: { role: "assistant", content: [], provider: "gateway", model: "response-alias" } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const [changed] = await listAllSessions({ force: true });
  assert.equal(changed.relation.thinkingLevel, "xhigh");
  assert.deepEqual(changed.relation.model, { provider: "gateway", id: "response-alias" });

  // Legacy child without a thinking record: no level is claimed, model comes from assistant message.
  writeSession(filePath, [entries[0], entries[1], assistantEntry("legacy", "meta", "Done")]);
  const [legacy] = await listAllSessions({ force: true });
  assert.deepEqual(legacy.relation.model, { provider: "test", id: "test-model" });
  assert.equal(legacy.relation.thinkingLevel, undefined);
});

test("session listing updates a child's relation when rewritten as a plain fork", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-cache-"));
  setTestAgentDir(t, dir);
  scanner.resetSessionScanIndexForTests();
  t.after(() => scanner.resetSessionScanIndexForTests());
  const projDir = join(dir, "sessions", "project");
  mkdirSync(projDir, { recursive: true });
  const filePath = join(projDir, "child.jsonl");
  const parentPath = join(projDir, "parent.jsonl");
  const header = JSON.stringify({ type: "session", version: 3, id: "cached-child", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir, parentSession: parentPath });
  writeFileSync(filePath, [
    header,
    JSON.stringify({
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: parentPath, profile: "Explore", description: "Cached" },
    }),
  ].join("\n") + "\n");

  assert.equal((await listAllSessions({ force: true }))[0].relation.kind, "subagent");
  assert.equal((await listAllSessions({ force: true }))[0].relation.kind, "subagent");
  writeFileSync(filePath, header + "\n");
  assert.equal((await listAllSessions({ force: true }))[0].relation.kind, "fork");
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "pi-web-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal( await resolveSessionIdByPath(filePath), sessionId);
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__piSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__piPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

test("resolves a matching session header without a catalogue scan", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-session-"));
  const sessionId = "target-session";
  const projectDir = join(agentDir, "sessions", "project");
  const filePath = join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(sessionHeader(sessionId, "/tmp/project"))}\n${JSON.stringify(userEntry("u1", null, "not scanned"))}\n`);

  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => { listSessions = originalListSessions; });

  assert.equal(await resolveSessionPath(sessionId), filePath);
  assert.equal(scans, 0);
  assert.equal(globalThis.__piPathToSessionIdCache?.get(sessionPathKey(filePath)), sessionId);

  resetSessionPathState();
  assert.equal(await resolveSessionIdByPath(filePath), sessionId);
  assert.equal(scans, 0);
  assert.equal(globalThis.__piSessionPathCache?.get(sessionId), filePath);
});

test("does not resolve a parent path outside the default session storage", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-outside-"));
  const externalDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-external-"));
  const externalPath = join(externalDir, "outside.jsonl");
  writeFileSync(externalPath, `${JSON.stringify(sessionHeader("outside-session", "/tmp/project"))}\n`);

  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => { listSessions = originalListSessions; rmSync(externalDir, { recursive: true, force: true }); });

  assert.equal(await resolveSessionIdByPath(externalPath), undefined);
  assert.equal(scans, 1);
});

test(
  "preserves project symlinks exposed by the session catalogue",
  { skip: process.platform === "win32" },
  async (t) => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-symlink-"));
    const externalDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-symlink-external-"));
    const sessionId = "symlink-session";
    const sessionFile = `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`;
    const externalPath = join(externalDir, sessionFile);
    const linkedPath = join(agentDir, "sessions", "linked-project", sessionFile);
    writeFileSync(externalPath, `${JSON.stringify(sessionHeader(sessionId, "/tmp/project"))}\n`);
    mkdirSync(join(agentDir, "sessions"), { recursive: true });
    symlinkSync(externalDir, join(agentDir, "sessions", "linked-project"), "dir");

    const originalListSessions = listSessions;
    let scans = 0;
    listSessions = async () => {
      scans += 1;
      return [
        {
          path: linkedPath, id: sessionId, cwd: "/tmp/project", created: new Date("2026-01-01T00:00:00.000Z"),
          modified: new Date("2026-01-01T00:00:00.000Z"), messageCount: 0, firstMessage: "(no messages)",
          allMessagesText: "",
        },
      ];
    };
    setTestAgentDir(t, agentDir);
    t.after(() => { listSessions = originalListSessions; rmSync(externalDir, { recursive: true, force: true }); });

    const listed = await listAllSessions({ force: true });
    assert.equal(listed[0]?.path, linkedPath);
    assert.equal(scans, 1);

    resetSessionListState();
    resetSessionPathState();
    scans = 0;
    assert.equal(await resolveSessionPath(sessionId), linkedPath);
    assert.equal(scans, 0);

    resetSessionPathState();
    assert.equal(await resolveSessionIdByPath(linkedPath), sessionId);
    assert.equal(scans, 0);
  },
);

test("falls back to the catalogue when a targeted candidate header is invalid", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-fallback-"));
  const sessionId = "target-session";
  const projectDir = join(agentDir, "sessions", "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify(sessionHeader("different-session", "/tmp/project"))}\n`);

  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => { listSessions = originalListSessions; });

  assert.equal(await resolveSessionPath(sessionId), null);
  assert.equal(scans, 1);
});

test("falls back to the catalogue when a targeted lookup finds duplicate IDs", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-duplicate-"));
  const sessionId = "target-session";
  for (const projectName of ["project-a", "project-b"]) {
    const projectDir = join(agentDir, "sessions", projectName);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify(sessionHeader(sessionId, "/tmp/project"))}\n`);
  }

  const originalListSessions = listSessions;
  const fallbackDir = join(agentDir, "sessions", "catalogue");
  const fallbackPath = join(fallbackDir, "fallback.jsonl");
  mkdirSync(fallbackDir, { recursive: true });
  writeFileSync(fallbackPath, `${JSON.stringify(sessionHeader(sessionId, "/tmp/project"))}\n`);
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [{
      path: fallbackPath,
      id: sessionId,
      cwd: "",
      created: new Date("2026-01-01T00:00:00.000Z"),
      modified: new Date("2026-01-01T00:00:00.000Z"),
      messageCount: 0,
      firstMessage: "(no messages)",
      allMessagesText: "",
    }];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => { listSessions = originalListSessions; });

  assert.equal(await resolveSessionPath(sessionId), fallbackPath);
  assert.equal(scans, 1);
});

test("forced session listing bypasses the fresh server cache", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  resetSessionListState();
  t.after(() => { listSessions = originalListSessions; resetSessionListState(); });

  await listAllSessions({ force: true });
  const version = getSessionListVersion();
  await listAllSessions();
  assert.equal(scans, 1);
  assert.equal(getSessionListVersion(), version, "cached sync reads must not notify other windows again");

  await listAllSessions({ force: true });
  assert.equal(scans, 2);
  assert.ok(getSessionListVersion() > version);
  const refreshedVersion = getSessionListVersion();
  invalidateSessionListCache();
  assert.ok(getSessionListVersion() > refreshedVersion);
});

test("a scan invalidated in flight retries before returning to its caller", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  let releaseFirstScan;
  let markFirstScanStarted;
  const firstScanStarted = new Promise((resolve) => { markFirstScanStarted = resolve; });
  const firstScanGate = new Promise((resolve) => { releaseFirstScan = resolve; });
  listSessions = async () => {
    scans += 1;
    if (scans === 1) {
      markFirstScanStarted();
      await firstScanGate;
    }
    return [];
  };
  resetSessionListState();
  t.after(() => { listSessions = originalListSessions; resetSessionListState(); });

  const listing = listAllSessions({ force: true });
  await firstScanStarted;
  invalidateSessionListCache();
  releaseFirstScan();
  await listing;

  assert.equal(scans, 2);
});

test("disk sessions replace runtime snapshots with the same id", () => {
  const base = {
    path: "/tmp/session.jsonl",
    id: "same-id",
    cwd: "/tmp",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:01.000Z",
    messageCount: 2,
    firstMessage: "persisted",
  };
  const persisted = { ...base };
  const runtime = {
    ...base,
    path: "/tmp/not-written-yet.jsonl",
    modified: "2026-01-01T00:00:02.000Z",
    firstMessage: "runtime",
    transient: true,
  };
  const runtimeOnly = { ...runtime, id: "runtime-only", modified: "2026-01-01T00:00:03.000Z" };

  const merged = mergeSessionLists([persisted], [runtime, runtimeOnly]);

  assert.deepEqual(merged.map((session) => session.id), ["runtime-only", "same-id"]);
  assert.equal(merged[1], persisted);
  assert.equal(merged[1].transient, undefined);
});

test("live subagent status and settings override disk metadata", () => {
  const base = {
    path: "/tmp/subagent.jsonl",
    id: "subagent",
    cwd: "/tmp",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:01.000Z",
    messageCount: 0,
    firstMessage: "task",
    relation: {
      kind: "subagent",
      parentSessionId: "parent",
      profile: "explore",
      description: "Inspect",
      status: "interrupted",
      model: { provider: "disk", id: "old" },
      thinkingLevel: "low",
    },
  };
  const live = {
    ...base,
    relation: { ...base.relation, status: "queued", model: { provider: "live", id: "current" }, thinkingLevel: "off" },
  };

  const [merged] = mergeSessionLists([base], [live]);

  assert.equal(merged.relation.status, "queued");
  assert.deepEqual(merged.relation.model, live.relation.model);
  assert.equal(merged.relation.thinkingLevel, "off");
  const [statusOnly] = mergeSessionLists([base], [{ ...live, relation: { ...live.relation, model: undefined, thinkingLevel: undefined } }]);
  assert.deepEqual(statusOnly.relation.model, base.relation.model);
  assert.equal(statusOnly.relation.thinkingLevel, "low");
  assert.equal(merged.path, base.path);
});

test("openSessionForRead reuses a parse until the file changes", (t) => {
  const dir = makeTempDir(t, "pi-web-read-cache-");
  const filePath = join(dir, "s.jsonl");
  const line = (entry) => JSON.stringify(entry) + "\n";
  writeFileSync(filePath, line(sessionHeader("read-cache", dir ))
    + line({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "one" } }));

  const first = openSessionForRead(filePath);
  assert.equal(openSessionForRead(filePath), first, "unchanged file: same parse");
  assert.equal(getSessionEntries(filePath).length, first.getEntries().length);

  appendFileSync(filePath, line({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "two" }] } }));
  assert.equal(takeCachedSessionForRpc(filePath), undefined, "never hand off a stale parse");
  const second = openSessionForRead(filePath);
  assert.notEqual(second, first, "an append invalidates the parse");
  assert.deepEqual(second.getEntries().map((entry) => entry.id), ["m1", "m2"]);
  assert.equal(takeCachedSessionForRpc(filePath), second);
  assert.equal(takeCachedSessionForRpc(filePath), undefined, "handoff is single-use");
  const readOnly = openSessionForRead(filePath);
  assert.notEqual(readOnly, second);
  second.branch("m1");
  assert.equal(readOnly.getLeafId(), "m2");
  const appended = second.appendSessionInfo("after handoff");
  assert.equal(openSessionForRead(filePath).getEntry(appended).parentId, "m1");
});

test("a routine run's marker labels the user message it sent, and only that one", () => {
  const marker = { type: "custom", id: "r1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-web:routine-run", data: { version: 1, routineId: "rt", runId: "rt:x", name: "Daily" } };
  const legacy = { ...marker, id: "r2", parentId: "u2", data: { version: 1, routineId: "rt", runId: "rt:y" } };
  const entries = [marker, userEntry("u1", "r1", "scheduled prompt"), userEntry("u2", "u1", "typed by hand"), legacy, userEntry("u3", "r2", "older run")];
  const context = buildSessionContext(entries);
  assert.deepEqual(context.entryIds, ["u1", "u2", "u3"]);
  assert.deepEqual(context.messages.map((message) => message.routineRun), [{ routineId: "rt", name: "Daily" }, undefined, { routineId: "rt" }]);
  assert.equal(entries[1].message.routineRun, undefined, "the stored message is not mutated");
});

test("a routine run shows the routine's current name, else the name stored at the run", () => {
  const marker = (id, parentId, data) => ({ type: "custom", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-web:routine-run", data: { version: 1, runId: "x", ...data } });
  const entries = [
    marker("r1", null, { routineId: "renamed", name: "Old" }), userEntry("u1", "r1", "a"),
    marker("r2", "u1", { routineId: "legacy" }), userEntry("u2", "r2", "b"),
    marker("r3", "u2", { routineId: "deleted", name: "Gone" }), userEntry("u3", "r3", "c"),
  ];
  const current = new Map([["renamed", "New"], ["legacy", "Legacy"]]);
  const context = buildSessionContext(entries, undefined, { routineName: (id) => current.get(id) });
  assert.deepEqual(context.messages.map((message) => message.routineRun.name), ["New", "Legacy", "Gone"]);
});

test("a routine marker labels nothing once another message came first, and survives a page boundary", () => {
  const marker = (id, parentId) => ({ type: "custom", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-web:routine-run", data: { version: 1, routineId: "rt", runId: id, name: "Daily" } });
  const reply = (id, parentId) => ({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
  // The run's command answered without a user message; the person's next message is theirs.
  const command = buildSessionContext([marker("r1", null), reply("a1", "r1"), userEntry("u1", "a1", "typed by hand")]);
  assert.equal(command.messages.at(-1).routineRun, undefined);
  // A page that starts at the run's prompt, its marker on the previous page.
  const entries = [userEntry("u0", null, "hi"), reply("a0", "u0"), marker("r2", "a0"), userEntry("u2", "r2", "scheduled"), reply("a2", "u2")];
  const page = buildSessionContext(entries, undefined, { tail: 2 });
  assert.deepEqual(page.entryIds, ["u2", "a2"]);
  assert.deepEqual(page.messages[0].routineRun, { routineId: "rt", name: "Daily" });
});

test("a run closed without a prompt labels nothing after it, in the chat and the session list", async () => {
  const { foldRoutineMarks, routineMarksInfo } = await jiti.import("./routine-run-entry.ts");
  const marker = { type: "custom", id: "r1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", customType: "pi-web:routine-run", data: { version: 1, routineId: "rt", runId: "rt:x", mode: "new_session", name: "Daily" } };
  const end = { type: "custom", id: "e1", parentId: "r1", timestamp: "2026-01-01T00:00:01.000Z", customType: "pi-web:routine-run-end", data: { version: 1, runId: "rt:x" } };
  const entries = [marker, end, userEntry("u1", "e1", "why did it fail?"), { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "auth" }] } }];
  assert.equal(buildSessionContext(entries).messages[0].routineRun, undefined);
  assert.equal(buildSessionContext(entries, undefined, { tail: 1 }).messages[0].routineRun, undefined, "a page starting at the message");
  const marks = {};
  for (const entry of entries) foldRoutineMarks(marks, entry);
  assert.deepEqual(routineMarksInfo(marks), { routineId: "rt" }, "the chat is listed in the sidebar");
});

// Pagination
const { computeSessionStats } = await jiti.import("./session-stats.ts");

// Build a linear chain of n entries: e0 -> e1 -> ... -> e(n-1).
function linearChain(n) {
  const entries = [];
  for (let i = 0; i < n; i++) {
    entries.push(mkEntry(`e${i}`, i === 0 ? null : `e${i - 1}`, new Date(1000 + i * 1000).toISOString(), { role: i % 2 === 0 ? "user" : "assistant", content: `msg ${i}` }));
  }
  return entries;
}

test("history and older pages strip signatures before deferral without changing records", () => {
  const entries = linearChain(4);
  entries[1].message.content = [
    { type: "text", text: "answer", textSignature: "provider-secret" },
    { type: "thinking", thinking: "reasoning", thinkingSignature: "provider-secret" },
    { type: "toolCall", id: "call", name: "test", thoughtSignature: "provider-secret", arguments: { thoughtSignature: "keep" } },
  ];
  const original = structuredClone(entries);
  for (const options of [
    {},
    { tail: 2 },
    { tail: 2, deferThinking: true, deferToolResultImages: true, sessionId: "test" },
  ]) {
    const context = buildSessionContext(entries, "e1", options);
    assert.equal(JSON.stringify(context).includes("provider-secret"), false);
    const assistant = context.messages.find((message) => message.role === "assistant");
    assert.equal(assistant.content[2].input.thoughtSignature, "keep");
  }
  const older = buildSessionContext(entries, "e2", { tail: 2, excludeLeaf: true, deferThinking: true });
  assert.equal(JSON.stringify(older).includes("provider-secret"), false);
  assert.equal(older.messages.find((message) => message.role === "assistant").content[2].input.thoughtSignature, "keep");
  assert.deepEqual(entries, original);
});

test("sliceActiveBranch returns the most-recent `tail` ancestors, in time order", () => {
  const entries = linearChain(100);
  const sliced = sliceActiveBranch(entries, "e99", 50);
  assert.equal(sliced.length, 50);
  assert.equal(sliced[0].id, "e50");
  assert.equal(sliced[sliced.length - 1].id, "e99");
});

test("sliceActiveBranch walks from leaf back toward root, not forward", () => {
  const entries = linearChain(10);
  const sliced = sliceActiveBranch(entries, "e5", 3);
  const ids = sliced.map((e) => e.id);
  assert.deepEqual(ids.slice(-3), ["e3", "e4", "e5"]);
  assert.equal(ids[0], "e2");
  assert.ok(!ids.includes("e6"));
});

test("sliceActiveBranch defaults to the last entry when leafId is null", () => {
  const entries = linearChain(7);
  const sliced = sliceActiveBranch(entries, null, 3);
  assert.deepEqual(sliced.map((e) => e.id), ["e4", "e5", "e6"]);
});

test("deep linear chain (5000 entries) slices without overflowing the stack", () => {
  const entries = linearChain(5000);
  // The recursion that #509 hit lived in any path-walk over the full chain.
  // An iterative slice over 5000 entries must not throw Maximum call stack size.
  const sliced = sliceActiveBranch(entries, "e4999", 50);
  assert.equal(sliced.length, 50);
  assert.equal(sliced[sliced.length - 1].id, "e4999");
});

test("buildSessionContext with tail returns only the tail window", () => {
  const entries = linearChain(300);
  const ctx = buildSessionContext(entries, "e299", { tail: 50 });
  assert.equal(ctx.messages.length, 50);
  assert.equal(ctx.entryIds.length, 50);
  assert.equal(ctx.entryIds[0], "e250");
  assert.equal(ctx.entryIds[ctx.entryIds.length - 1], "e299");
  assert.equal(ctx.hasMore, true);
});

test("tail window extends back to the user that starts the cut turn", () => {
  const entries = [
    mkEntry("u0", null, "t0", { role: "user", content: "older" }),
    mkEntry("a0", "u0", "t1", { role: "assistant", content: "older answer" }),
    mkEntry("u1", "a0", "t2", { role: "user", content: "now" }),
  ];
  for (let i = 0; i < 80; i++) {
    entries.push(mkEntry(`t${i}`, i === 0 ? "u1" : `t${i - 1}`, `t${3 + i}`, { role: "assistant", content: [{ type: "toolCall", toolCallId: `c${i}`, toolName: "bash", input: {} }] }));
  }
  const leaf = "t79";
  const sliced = sliceActiveBranch(entries, leaf, 50);
  assert.equal(sliced[0].id, "u1");
  assert.equal(sliced[sliced.length - 1].id, leaf);
  assert.equal(sliced.length, 81);
  const ctx = buildSessionContext(entries, leaf, { tail: 50 });
  assert.equal(ctx.entryIds[0], "u1");
  assert.equal(ctx.messages[0].role, "user");
  assert.equal(ctx.hasMore, true);
});

test("tail window extends back to a compaction anchor", () => {
  const entries = [
    mkEntry("u0", null, "t0", { role: "user", content: "old" }),
    { id: "compact", parentId: "u0", type: "compaction", timestamp: "t1", summary: "summary", firstKeptEntryId: "a0", tokensBefore: 10 },
  ];
  for (let i = 0; i < 60; i++) {
    entries.push(mkEntry(`a${i}`, i === 0 ? "compact" : `a${i - 1}`, `t${2 + i}`, { role: "assistant", content: "step" }));
  }
  const sliced = sliceActiveBranch(entries, "a59", 50);
  assert.equal(sliced[0].id, "compact");
  assert.equal(sliced.length, 61);
});

test("pagination uses extension run boundaries and retains the reply that proves them", async () => {
  const { getMessageGroupBoundaries } = await jiti.import("./message-display.ts");
  const messages = [
    { role: "user", content: "start" },
    { role: "assistant", content: "Started the job", stopReason: "stop" },
    { role: "custom", customType: "completion", display: true, content: "done" },
    { role: "bashExecution", command: "pwd", output: "/tmp" },
    { role: "custom", customType: "wakeup", display: false, content: "wake up" },
    { role: "assistant", content: "The job finished", stopReason: "stop" },
  ];
  for (const display of [true, false]) {
    for (const stopReason of ["stop", "aborted", "length", "error"]) {
      const entries = messages.map((message, i) => ({
        id: `e${i}`, parentId: i ? `e${i - 1}` : null,
        type: message.role === "custom" ? "custom_message" : "message",
        timestamp: new Date(i * 1000).toISOString(),
        ...(message.role === "custom" ? { ...message, display: i === 2 ? display : false } : {
          message: i === 1 ? { ...message, stopReason } : message,
        }),
      }));
      // A sibling branch must not influence the inferred boundary.
      entries.push({ id: "sibling", parentId: "e1", type: "message", message: { role: "user", content: "other branch" } });
      const split = stopReason === "stop" || stopReason === "aborted";
      for (const tail of [1, 2]) {
        const context = buildSessionContext(entries, "e5", { tail });
        assert.equal(context.entryIds[0], split ? "e1" : "e0");
        assert.equal(context.entryIds.at(-1), "e5");
        assert.equal(context.hasMore, split);
        assert.deepEqual([...getMessageGroupBoundaries(context.messages).keys()], split ? [display ? 1 : 3] : [0]);
        const older = buildSessionContext(entries, context.oldestEntryId, { tail, excludeLeaf: true });
        assert.deepEqual([...older.entryIds, ...context.entryIds], messages.map((_, i) => `e${i}`));
      }
    }
  }
});

test("pagination stops at fixed subagent boundaries without extension inference", () => {
  const entries = linearChain(4);
  entries[2] = { ...entries[2], type: "custom_message", customType: "subagent-notification", display: true, content: "done" };
  assert.deepEqual(sliceActiveBranch(entries, "e3", 1).map((entry) => entry.id), ["e2", "e3"]);
});

test("pagination keeps in-run reports with the parent work but can start at an idle wakeup", () => {
  const entries = linearChain(4);
  for (const delivery of ["steer", "followUp"]) {
    entries[2] = { ...entries[2], type: "custom_message", customType: "pi-web:subagent-notification", display: true, content: "done", details: { delivery } };
    const context = buildSessionContext(entries, "e3", { tail: 1 });
    assert.equal(context.entryIds[0], delivery === "steer" ? "e0" : "e2");
    assert.equal(context.messages.find((m) => m.role === "custom").details.delivery, delivery);
  }
});

test("tail window stops extending at the 1000-entry cap", () => {
  const entries = [];
  for (let i = 0; i < 1200; i++) {
    entries.push(mkEntry(`a${i}`, i === 0 ? null : `a${i - 1}`, `t${i}`, { role: "assistant", content: "step" }));
  }
  const sliced = sliceActiveBranch(entries, "a1199", 50);
  assert.equal(sliced.length, 1000);
  assert.equal(sliced[0].id, "a200");
  assert.equal(sliced[sliced.length - 1].id, "a1199");
});

test("buildSessionContext without tail still returns the full chain", () => {
  const entries = linearChain(20);
  const ctx = buildSessionContext(entries, "e19");
  assert.equal(ctx.messages.length, 20);
});

test("buildSessionContext excludeLeaf pages upward without duplicating `before`", () => {
  // User path: client has [e48..e52], requests the page before e48 (older).
  // excludeLeaf must start from e47's parent so e48 is NOT re-fetched.
  const entries = linearChain(100);
  const page1 = buildSessionContext(entries, "e52", { tail: 5 }).entryIds;
  assert.deepEqual(page1, ["e48", "e49", "e50", "e51", "e52"]);
  const oldest = page1[0]; // e48
  const page2 = buildSessionContext(entries, oldest, { tail: 5, excludeLeaf: true }).entryIds;
  assert.equal(page2[page2.length - 1], "e47");
  assert.ok(!page2.includes(oldest), "page2 must not duplicate the `before` boundary");
  // Adjacent pages share no id -> prepending never double-renders.
  assert.ok(page1.every((id) => !page2.includes(id)));
});

test("pagination stops before the root instead of returning it again", () => {
  const entries = linearChain(3);
  const page = buildSessionContext(entries, "e0", { tail: 5, excludeLeaf: true });
  assert.deepEqual(page.entryIds, []);
  assert.equal(page.hasMore, false);
});

test("a page starting at the first prompt has no more history despite hidden entries before it", () => {
  const entries = linearChain(60);
  entries[0].parentId = "system";
  entries.unshift(
    { id: "model", parentId: null, type: "model_change", timestamp: "t", provider: "test", modelId: "m" },
    mkEntry("system", "model", "t", { role: "system", content: "prompt" }),
  );
  const page = (tail) => buildSessionContext(entries, "e59", { tail });
  assert.equal(page(60).entryIds[0], "e0");
  assert.equal(page(60).hasMore, false);
  assert.equal(page(58).entryIds[0], "e2");
  assert.equal(page(58).hasMore, true);
});

test("pagination preserves chronological order across compaction", () => {
  const entries = [
    mkEntry("u1", null, "t1", { role: "user", content: "old" }),
    mkEntry("a1", "u1", "t2", { role: "assistant", content: "answer" }),
    mkEntry("u2", "a1", "t3", { role: "user", content: "kept" }),
    { id: "compact", parentId: "u2", type: "compaction", timestamp: "t4", summary: "summary", firstKeptEntryId: "u2", tokensBefore: 10 },
    mkEntry("u3", "compact", "t5", { role: "user", content: "new" }),
  ];
  const page1 = buildSessionContext(entries, "u3", { tail: 3 });
  assert.deepEqual(page1.entryIds, ["u2", "compact", "u3"]);
  assert.equal(page1.oldestEntryId, "u2");
  const page2 = buildSessionContext(entries, page1.oldestEntryId, { tail: 3, excludeLeaf: true });
  assert.deepEqual(page2.entryIds, ["u1", "a1"]);
  assert.ok(page2.entryIds.every((id) => !page1.entryIds.includes(id)));
});

test("pagination loses no history when compaction kept entries fall outside the page", () => {
  const entries = linearChain(20);
  entries[8].parentId = "compact1";
  entries[18].parentId = "compact2";
  for (const [id, parentId, firstKeptEntryId] of [["compact1", "e7", "e2"], ["compact2", "e17", "e12"]]) {
    entries.splice(entries.findIndex((entry) => entry.id === parentId) + 1, 0, {
      id, parentId, firstKeptEntryId, type: "compaction",
      timestamp: new Date(30000).toISOString(), summary: id, tokensBefore: 100,
    });
  }

  for (const tail of [1, 3, 5, 50]) {
    let page = buildSessionContext(entries, "e19", { tail });
    let ids = [...page.entryIds];
    while (page.hasMore) {
      const cursor = page.oldestEntryId;
      page = buildSessionContext(entries, cursor, { tail, excludeLeaf: true });
      assert.notEqual(page.oldestEntryId, cursor);
      assert.ok(page.entryIds.length > 0);
      assert.ok(page.entryIds.length <= Math.max(tail, 1000));
      assert.equal(page.messages.length, page.entryIds.length);
      ids = [...page.entryIds, ...ids];
    }
    assert.deepEqual(ids, entries.map((entry) => entry.id), `tail=${tail}`);
  }
});

test("tail pagination preserves settings from earlier entries", () => {
  const entries = linearChain(60);
  entries[0].parentId = "model";
  entries.unshift(
    { id: "thinking", parentId: null, type: "thinking_level_change", timestamp: new Date(0).toISOString(), thinkingLevel: "high" },
    { id: "model", parentId: "thinking", type: "model_change", timestamp: new Date(1).toISOString(), provider: "test", modelId: "full-context-model" },
  );
  const context = buildSessionContext(entries, "e59", { tail: 50 });
  assert.equal(context.thinkingLevel, "high");
  assert.deepEqual(context.model, { provider: "test", modelId: "full-context-model" });
});

test("buildSessionContext accepts a large tail and returns the whole chain", () => {
  const entries = linearChain(5000);
  const ctx = buildSessionContext(entries, "e4999", { tail: 5000 });
  assert.equal(ctx.messages.length, 5000);
  // NOTE: the 1000 cap is enforced at the route layer (Math.min(rawTail, 1000)),
  // see app/api/sessions/[id]/{route,context/route}.test.mjs.
});

test("real sessions may store assistant content as a string (deferThinking guard)", () => {
  // Regression for the long-session 500: entryToUiMessage calls content.map in
  // the deferThinking branch, but real assistant content can be a plain string.
  const entries = [
    mkEntry("u1", null, new Date(1).toISOString(), { role: "user", content: "hi" }),
    mkEntry("a1", "u1", new Date(2).toISOString(), { role: "assistant", content: "a string reply, not a block array" }),
  ];
  const ctx = buildSessionContext(entries, "a1", { deferThinking: true, tail: 50 });
  assert.equal(ctx.messages.length, 2);
  assert.deepEqual(ctx.messages[1].content, [{ type: "text", text: "a string reply, not a block array" }]);
});

test("session stats cover the full file independently of the displayed tail", () => {
  const entries = linearChain(100);
  entries[1].message.content = [{ type: "toolCall" }];
  entries[1].message.usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.5 } };
  entries.push({
    id: "compact",
    parentId: "e99",
    type: "compaction",
    timestamp: new Date(200000).toISOString(),
    summary: "summary",
    firstKeptEntryId: "e90",
    tokensBefore: 10,
    usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: { total: 1.5 } },
  });

  assert.deepEqual(computeSessionStats(entries), {
    userMessages: 50,
    assistantMessages: 50,
    toolCalls: 1,
    toolResults: 0,
    totalMessages: 100,
    tokens: { input: 11, output: 22, cacheRead: 33, cacheWrite: 44, total: 110 },
    cost: 2,
    // The fixture only records cost.total; per-class splits are covered in session-stats.test.mjs.
    costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    timing: { calls: 0, ttftMs: 0, genMs: 0, genTokens: 0 },
  });
});

// session-reader-context-edit
const uncachedJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { buildSessionContext: contextEditBuildSessionContext } = await uncachedJiti.import("./session-reader.ts");
const { computeSessionStats: contextEditComputeSessionStats } = await uncachedJiti.import("./session-stats.ts");

/**
 * Pi 0.87 persists retry and overflow recovery as `context_edit` entries: an
 * append-only entry that omits or rewrites an earlier message for the provider
 * while raw history, usage and the UI stay untouched. Pi Web therefore renders
 * the raw transcript and simply must not choke on the new entry type.
 */
function sessionWithContextEdit() {
  return [
    mkEntry("e1", null, "2026-01-01T00:00:00.000Z", { role: "user", content: "first question" }),
    {
      id: "e2", parentId: "e1", type: "message", timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "abandoned attempt" }],
        stopReason: "error",
        errorMessage: "provider dropped the stream",
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      },
    },
    // The abandoned attempt is omitted from model context only.
    { id: "e3", parentId: "e2", type: "context_edit", timestamp: "2026-01-01T00:00:02.000Z", targetId: "e2", replacement: null },
    { id: "e4", parentId: "e3", type: "usage", kind: "cache_warm", timestamp: "2026-01-01T00:00:03.000Z", provider: "p", model: "m", usage: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } } },
    mkEntry("e5", "e4", "2026-01-01T00:00:04.000Z", { role: "assistant", content: [{ type: "text", text: "real answer" }], stopReason: "stop" }),
    mkEntry("e6", "e5", "2026-01-01T00:00:05.000Z", { role: "user", content: "second question" }),
  ];
}

test("context_edit and usage entries never render as chat messages", () => {
  const context = contextEditBuildSessionContext(sessionWithContextEdit(), "e6");
  const roles = context.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "assistant", "user"]);
  // The omitted attempt stays in raw history: `replacement: null` affects model
  // context only, and Pi Web shows what the session file actually recorded.
  assert.ok(context.messages.some((m) => m.role === "assistant" && m.content?.[0]?.text === "abandoned attempt"));
});

test("both new entry types are mapped back to their own entry ids for pagination", () => {
  const context = contextEditBuildSessionContext(sessionWithContextEdit(), "e6");
  assert.equal(context.entryIds.length, context.messages.length);
  // A phantom id here would break Load earlier / fork navigation.
  assert.ok(!context.entryIds.includes("e3"), "context_edit must not claim a rendered message slot");
  assert.ok(!context.entryIds.includes("e4"), "usage must not claim a rendered message slot");
  assert.deepEqual(context.entryIds, ["e1", "e2", "e5", "e6"]);
});

test("usage entries still reach the token and cost totals", () => {
  const stats = contextEditComputeSessionStats(sessionWithContextEdit());
  // 10 (assistant) + 5 (cache warm) input tokens across both usage records.
  assert.equal(stats.tokens.input, 15);
  assert.equal(stats.assistantMessages, 2);
  assert.ok(Math.abs(stats.cost - 0.012) < 1e-9);
});

// session-reader-latest-entry
const latestEntryUncachedJiti = makeJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { readLatestEntryIdFromFile, readSessionEntryById, cacheSessionPath: latestCacheSessionPath } = await latestEntryUncachedJiti.import("./session-reader.ts");

const HEADER = JSON.stringify({ type: "session", version: 3, id: "session-id", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" });

function entry(id, parentId = null) {
  return JSON.stringify({ id, parentId, type: "message", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: id } });
}

async function inTempFile(t, content) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl");
  await writeFile(path, content);
  return path;
}

test("lazy entry reads prefer live, then cached or streamed top-level ids", async (t) => {
  const path = await inTempFile(t, [HEADER, entry("other", "target"), '{"id":"target",',
    entry("filler").replace('"user"', JSON.stringify("x".repeat(1024 * 1024))), entry("target")].join("\r\n"));
  const live = { isAlive: () => true, inner: { sessionManager: { getEntry: id => id === "live" ? { id } : undefined } } };
  assert.deepEqual(await readSessionEntryById("not-on-disk", "live", live), { id: "live" });
  latestCacheSessionPath("session-id", path);
  for (const limit of [Infinity, 0]) {
    assert.deepEqual(await readSessionEntryById("session-id", "target", live, limit), JSON.parse(entry("target")));
    assert.equal(await readSessionEntryById("session-id", "session-id", undefined, limit), undefined);
  }
});

test("oversize v1 entry lookup delegates id migration to the SDK", async (t) => {
  const path = await inTempFile(t, [HEADER.replace('"version":3,', ''), entry("old").replace('"id":"old",', '')].join("\n"));
  latestCacheSessionPath("session-id", path);
  assert.equal(await readSessionEntryById("session-id", "absent", undefined, 0), undefined);
  const migrated = JSON.parse((await readFile(path, "utf8")).split("\n")[1]);
  assert.ok(migrated.id);
  assert.deepEqual(await readSessionEntryById("session-id", migrated.id, undefined, 0), migrated);
});

test("returns the newest entry id, not the session header's session id", async (t) => {
  // The header carries the session id rather than an entry id, so a probe that
  // returned it would never match and would evict on every read.
  const path = await inTempFile(t, `${HEADER}\n${entry("e1")}\n${entry("e2", "e1")}\n`);
  assert.equal(readLatestEntryIdFromFile(path), "e2");
});

test("skips a torn trailing line left by a concurrent append", async (t) => {
  // appendFileSync is not atomic from a reader's perspective.
  const path = await inTempFile(t, `${HEADER}\n${entry("e1")}\n{"id":"e2","parentId":"e1","type":"mess`);
  assert.equal(readLatestEntryIdFromFile(path), "e1");
});

test("tolerates a trailing newline and blank lines", async (t) => {
  const path = await inTempFile(t, `${HEADER}\n${entry("e1")}\n\n\n`);
  assert.equal(readLatestEntryIdFromFile(path), "e1");
});

test("returns null for a missing file, an empty file, or a header-only file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(readLatestEntryIdFromFile(join(dir, "absent.jsonl")), null);
  const empty = await inTempFile(t, "");
  assert.equal(readLatestEntryIdFromFile(empty), null);
  const headerOnly = await inTempFile(t, `${HEADER}\n`);
  assert.equal(readLatestEntryIdFromFile(headerOnly), null);
});

test("stays bounded: the newest entry is found far beyond the read window", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "big.jsonl");
  await writeFile(path, `${HEADER}\n${entry("old")}\n`);
  // Append a large body so the newest entry sits well past any bounded window.
  const filler = `${entry("filler")}\n`;
  await appendFile(path, filler.repeat(4000));
  await appendFile(path, `${entry("newest")}\n`);

  assert.equal(readLatestEntryIdFromFile(path), "newest");

  // A window too small to contain the newest complete line finds nothing rather
  // than a wrong id: the probe never guesses.
  assert.equal(readLatestEntryIdFromFile(path, 10), null);
});

test("reads CRLF files written on Windows", async (t) => {
  const path = await inTempFile(t, `${HEADER}\r\n${entry("e1")}\r\n${entry("e2", "e1")}\r\n`);
  assert.equal(readLatestEntryIdFromFile(path), "e2");
});

test("a partially written line inside the window does not mask an earlier entry", async (t) => {
  // Simulate a writer that flushed half a line into a file that already had one.
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl");
  await writeFile(path, `${HEADER}\n${entry("e1")}\n`);
  const fd = openSync(path, "a");
  try {
    writeSync(fd, '{"id":"e2","paren');
  } finally {
    closeSync(fd);
  }
  assert.equal(readLatestEntryIdFromFile(path), "e1");
});

test("a wrapper's own append is always known, so reads cannot evict in a loop", async (t) => {
  const { SessionManager } = await latestEntryUncachedJiti.import("@earendil-works/pi-coding-agent");
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const manager = SessionManager.create(dir, dir);
  const entryIds = () => manager.getEntries().map((e) => e.id);
  const probe = () => readLatestEntryIdFromFile(manager.getSessionFile() ?? "");

  // Pi >= 0.99 persists the session at its first user message.
  manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  assert.equal(probe(), entryIds().at(-1), "the first flush must be visible to the probe");

  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
  assert.equal(probe(), entryIds().at(-1));

  // Later entries are appended directly, so the wrapper always knows its own tail.
  manager.appendMessage({ role: "user", content: "again", timestamp: Date.now() });
  const second = entryIds().at(-1);
  const found = probe();
  assert.equal(found, second);
  assert.ok(entryIds().includes(found), "a self-append must always be found in the wrapper");
});

test("an entry appended by another process is unknown to the wrapper", async (t) => {
  const { SessionManager } = await latestEntryUncachedJiti.import("@earendil-works/pi-coding-agent");
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "ours", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now() });
  const known = manager.getEntries().map((e) => e.id);

  // Another pi process appends to the same file, as the TUI would.
  await appendFile(
    manager.getSessionFile() ?? "",
    `${JSON.stringify(mkEntry("external-1", known.at(-1), new Date().toISOString(), { role: "user", content: "from the TUI" }))}\n`,
  );

  const found = readLatestEntryIdFromFile(manager.getSessionFile() ?? "");
  assert.equal(found, "external-1");
  assert.ok(!known.includes(found), "the external entry must look unknown, triggering a rebuild");
});

test("an entry larger than the probe window is reported, not silently missed", async (t) => {
  const { probeLatestEntryId } = await latestEntryUncachedJiti.import("./session-reader.ts");
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tail-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "huge.jsonl");

  // A single image-bearing tool result can dwarf the window. The newest line then
  // has no complete line inside it, and returning "unchanged" would leave a stale
  // wrapper in place — exactly the bug this probe exists to fix.
  const huge = JSON.stringify(mkEntry("huge-1", "e1", "2026-01-01T00:00:02.000Z", { role: "toolResult", toolCallId: "t1", content: [{ type: "image", data: "A".repeat(200_000) }] }));
  await writeFile(path, `${HEADER}\n${entry("e1")}\n${huge}\n`);

  const probe = probeLatestEntryId(path);
  assert.equal(probe.entryId, null, "the newest line does not fit the window");
  assert.equal(probe.overlongLine, true, "the caller must be told the window could not answer");

  // A window big enough resolves it normally.
  const big = probeLatestEntryId(path, 512 * 1024);
  assert.equal(big.entryId, "huge-1");
  assert.equal(big.overlongLine, false);
});

test("a normal file never reports an overlong line", async (t) => {
  const { probeLatestEntryId } = await latestEntryUncachedJiti.import("./session-reader.ts");
  const path = await inTempFile(t, `${HEADER}\n${entry("e1")}\n${entry("e2", "e1")}\n`);
  const probe = probeLatestEntryId(path);
  assert.equal(probe.entryId, "e2");
  assert.equal(probe.overlongLine, false);
});

test("export and context handle stale leaf ids differently", async () => {
  const { buildSessionMarkdown } = await jiti.import("./session-export-markdown.ts");
  const entries = [userEntry("u1", null, "Latest question"), assistantEntry("a1", "u1", "Latest reply")];
  const missing = "deleted-leaf";
  assert.deepEqual(buildSessionContext(entries, missing).entryIds, []);
  assert.deepEqual(buildSessionContext(entries, null).entryIds, []);
  assert.deepEqual(buildSessionContext(entries).entryIds, ["u1", "a1"]);
  for (const leafId of [undefined, null, missing]) {
    const result = buildSessionMarkdown(entries, { leafId });
    assert.equal(result.ok, true);
    assert.match(result.markdown, /Latest reply/);
  }
});
