import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { getEventListeners } from "node:events";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";

const {
  advanceSubagentTurnLimit, buildParentContextText, commitSubagentTerminal, createSubagentController, deriveSubagentOutcome,
  getSubagentNotificationHeader, isSubagentQueued, parseSubagentModel, subagentSkillCatalogMessage,
} = await createJiti(import.meta.url).import("./subagent-runtime.ts");

function mkController(overrides = {}) {
  return createSubagentController({
    getSession: () => undefined, resolveSessionPath: async () => null, registerSession() {}, invalidateSessionList() {}, ...overrides,
  });
}

function mkWrapper(inner, overrides = {}) { return { isAlive: () => true, isClosing: () => false, isRunning: () => false, inner, ...overrides }; }

function assistant(content, stopReason = "stop", errorMessage) {
  return { role: "assistant", content, provider: "test", model: "test", stopReason,...(errorMessage ? { errorMessage } : {}) };
}

test("parent context keeps conversational text and summaries without storage payloads", () => {
  const context = buildParentContextText([
    { role: "user", content: [{ type: "text", text: "Inspect auth" }, { type: "image", data: "large" }] },
    assistant([
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "The auth check is missing" },
      { type: "toolCall", id: "call", name: "read", arguments: { path: "secret.ts" } },
    ]),
    { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "large tool output" }] },
    { role: "compactionSummary", summary: "The team chose middleware", tokensBefore: 1000, timestamp: 1 },
    { role: "custom", customType: "notice", content: "UI-only notice", display: true, timestamp: 2 },
  ]);

  assert.equal(context, ["[User]\nInspect auth", "[Assistant]\nThe auth check is missing", "[Summary]\nThe team chose middleware",].join("\n\n"));
  assert.doesNotMatch(context, /private reasoning|secret\.ts|large tool output|UI-only notice|large/);
});

test("parent context keeps recent complete messages when the limit is reached", () => {
  const context = buildParentContextText([
    { role: "user", content: [{ type: "text", text: "old context that does not fit" }] },
    assistant([{ type: "text", text: "recent answer" }]),
    { role: "user", content: [{ type: "text", text: "latest question" }] },
  ], 85);

  assert.equal(context, ["[Earlier parent context omitted]", "[Assistant]\nrecent answer", "[User]\nlatest question",].join("\n\n"));
  assert.doesNotMatch(context, /old context/);
});

test("parent context enforces its limit in UTF-8 bytes, keeping the end of an oversized latest message", () => {
  const oversized = buildParentContextText([
    { role: "user", content: [{ type: "text", text: "old" }] },
    { role: "user", content: [{ type: "text", text: `${"汉😀".repeat(20_000)}LATEST_REQUEST` }] },
  ]);
  assert.match(oversized, /^\[Earlier parent context omitted\]\n\n\[User\]\n…/);
  assert.ok(oversized.endsWith("LATEST_REQUEST"));
  assert.doesNotMatch(oversized, /\bold\b/);
  assert.ok(oversized.isWellFormed(), "no emoji is cut in half");
  assert.ok(Buffer.byteLength(oversized, "utf8") <= 50_000);
  assert.ok(Buffer.byteLength(oversized, "utf8") > 49_990);

  const section = `[User]\n${"x".repeat(100)}`;
  const message = [{ role: "user", content: [{ type: "text", text: "x".repeat(100) }] }];
  assert.equal(buildParentContextText(message, Buffer.byteLength(section)), section);
  const cut = buildParentContextText(message, Buffer.byteLength(section) - 1);
  assert.match(cut, /^\[Earlier parent context omitted\]\n\n\[User\]\n…x+$/);
  assert.equal(Buffer.byteLength(cut, "utf8"), Buffer.byteLength(section) - 1);
  // Too small for any of it: only the note.
  assert.equal(buildParentContextText(message, 40), "[Earlier parent context omitted]");
});

test("subagent outcomes preserve useful text before an aborted tail", () => {
  const outcome = deriveSubagentOutcome([
    assistant([{ type: "text", text: "Useful partial result" }]),
    assistant([{ type: "text", text: "" }], "aborted", "Request was aborted"),
  ], { abortRequested: false, turnLimitReached: false });

  assert.deepEqual(outcome, { status: "aborted", result: "Useful partial result" });
});

test("subagent outcomes report provider errors instead of completed without output", () => {
  const outcome = deriveSubagentOutcome([assistant([], "error", "Provider unavailable"),], { abortRequested: false, turnLimitReached: false });

  assert.deepEqual(outcome, { status: "failed", error: "Provider unavailable" });
  assert.deepEqual(
    deriveSubagentOutcome([], { abortRequested: false, turnLimitReached: false }),
    { status: "failed", error: "Subagent completed without text output" },
  );
});

test("a terminal persistence failure is explicit and cannot become a ready result", () => {
  const run = completedRun();
  const committed = commitSubagentTerminal({ appendCustomEntry() { throw new Error("disk full"); }, }, run);

  assert.equal(committed.persisted, false);
  assert.equal(committed.run.status, "failed");
  assert.match(committed.run.error, /Failed to persist subagent result: disk full/);
});

test("turn limits accept a final response but reject a tool-only wrap-up", () => {
  assert.deepEqual(
    deriveSubagentOutcome([assistant([{ type: "text", text: "Final answer" }]),], { abortRequested: false, turnLimitReached: true }),
    { status: "completed", wrappedAtTurnLimit: true, result: "Final answer" },
  );
  assert.deepEqual(
    deriveSubagentOutcome([
      assistant([{ type: "toolCall", id: "call", name: "read", arguments: {} }], "toolUse"),
    ], { abortRequested: false, turnLimitReached: true }),
    { status: "failed", error: "Subagent reached its turn limit before producing a final response" },
  );
  assert.deepEqual(
    deriveSubagentOutcome([
      assistant([{ type: "text", text: "I will keep checking" }, { type: "toolCall", id: "call", name: "read", arguments: {} },], "toolUse"),
    ], { abortRequested: false, turnLimitReached: true }),
    { status: "failed", result: "I will keep checking", error: "Subagent reached its turn limit before producing a final response" },
  );
  assert.deepEqual(
    deriveSubagentOutcome([], { abortRequested: false, turnLimitReached: true }),
    { status: "failed", error: "Subagent reached its turn limit before producing a final response" },
  );
});

test("turn-limit transitions distinguish natural completion and the wrap-up turn", () => {
  const initial = { turnCount: 0, wrapUpRequested: false, turnLimitReached: false };
  const natural = advanceSubagentTurnLimit( initial, assistant([{ type: "text", text: "Natural answer" }]), 1);
  assert.deepEqual(natural, { state: { turnCount: 1, wrapUpRequested: false, turnLimitReached: false }, requestWrapUp: false, });

  const limited = advanceSubagentTurnLimit(initial, assistant([{ type: "toolCall", id: "call", name: "read", arguments: {} }], "toolUse"), 1);
  assert.equal(limited.requestWrapUp, true);
  const wrapped = advanceSubagentTurnLimit( limited.state, assistant([{ type: "text", text: "Wrapped answer" }]), 1);
  assert.equal(wrapped.state.turnLimitReached, true);
  assert.deepEqual(
    deriveSubagentOutcome(
      [assistant([{ type: "text", text: "Wrapped answer" }])],
      { abortRequested: false, turnLimitReached: wrapped.state.turnLimitReached },
    ),
    { status: "completed", wrappedAtTurnLimit: true, result: "Wrapped answer" },
  );

  const unfinished = advanceSubagentTurnLimit(limited.state, assistant([{ type: "toolCall", id: "again", name: "read", arguments: {} }], "toolUse"), 1);
  assert.equal(unfinished.state.turnLimitReached, true);
  assert.equal(
    deriveSubagentOutcome(
      [assistant([{ type: "toolCall", id: "again", name: "read", arguments: {} }], "toolUse")],
      { abortRequested: false, turnLimitReached: unfinished.state.turnLimitReached },
    ).status,
    "failed",
  );
});

test("disabled built-in subagents reject stale Agent calls before starting", async () => {
  const checked = [];
  const controller = mkController({
    getSession: () => ({ isAlive: () => true, cwd: "/chat", sessionFile: "/chat/parent.jsonl" }),
    isSubagentsEnabled: (cwd) => { checked.push(cwd); return false; },
  });

  await assert.rejects(
    controller.extensionRuntime.start({
      parentContext: { sessionManager: { getSessionId: () => "parent" } }, parentToolCallId: "call", profile: "explore", task: "Inspect",
      description: "Inspect",
    }),
    /built-in sub-agents are disabled/,
  );
  assert.deepEqual(checked, ["/chat"]);
});

test("a project with sub-agents off cannot resume an earlier child", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  globalThis.__piSubagentRuns = new Map([["child", { run: { sessionId: "child", parentSessionId: "parent", status: "completed" } }],]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  const controller = mkController({
    getSession: () => ({ isAlive: () => true, cwd: "/chat", sessionFile: "/chat/parent.jsonl" }),
    resolveSessionPath: async () => { throw new Error("must not reopen the child"); }, isSubagentsEnabled: () => false,
  });

  await assert.rejects(
    controller.extensionRuntime.resume({
      parentContext: { sessionManager: { getSessionId: () => "parent" } }, parentToolCallId: "call", sessionId: "child", task: "Continue",
      description: "Continue",
    }),
    /disabled for this project/,
  );
});

test("a pinned read-only parent refuses a live write-capable resume without modifying the child", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-resume-refusal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, "child.jsonl");
  await writeFile(sessionFile, "unchanged");
  const entries = [{ type: "custom", customType: "pi-web:subagent", data: {
    version: 1, parentSessionId: "parent", parentSessionPath: "/parent.jsonl", parentToolCallId: "old", profile: "explore",
  } }];
  const child = mkWrapper({
      sessionManager: { getEntries: () => entries, appendCustomEntry: () => assert.fail("must not persist a refused resume") },
      getActiveToolNames: () => ["read", "powershell"],
    }, { sessionFile });
  const controller = createSubagentController({
    getSession: (id) => id === "child" ? child : { cwd: dir, isAlive: () => true, inner: {} }, isSubagentsEnabled: () => true,
  });
  const parentContext = { sessionManager: {
    getSessionId: () => "parent",
    getEntries: () => [{ type: "custom", customType: "pi-web:tool-selection", data: { version: 1, tools: ["read"] } }],
  } };
  await assert.rejects(controller.extensionRuntime.resume({
    parentContext, parentToolCallId: "new", sessionId: "child", task: "Continue", description: "Continue",
  }), /read-only session cannot resume.*explore/);
});

test("a read-only parent refuses worktree isolation on start and resume, even for a read-only child", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-readonly-worktree-"));
  // The built-in "explore", not a user's own override of it.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(dir, { recursive: true, force: true });
  });
  const sessionFile = join(dir, "child.jsonl");
  await writeFile(sessionFile, "unchanged");
  const entries = [
    { type: "custom", customType: "pi-web:subagent", data: {
      version: 1, parentSessionId: "parent", parentSessionPath: "/parent.jsonl", parentToolCallId: "old", profile: "explore", isolation: "worktree",
    } },
  ];
  const child = mkWrapper({
    sessionManager: { getEntries: () => entries, appendCustomEntry: () => assert.fail("must not persist a refused resume") },
    getActiveToolNames: () => ["read"],
  }, { sessionFile });
  const controller = mkController({
    getSession: (id) => id === "child" ? child : { cwd: dir, isAlive: () => true, sessionFile: join(dir, "parent.jsonl"), inner: {} },
    registerSession: () => assert.fail("must not create a child"),
    isSubagentsEnabled: () => true,
  });
  const request = {
    parentContext: { sessionManager: {
      getSessionId: () => "parent",
      getEntries: () => [{ type: "custom", customType: "pi-web:tool-selection", data: { version: 1, tools: ["read"] } }],
    } },
    parentToolCallId: "new", task: "Inspect", description: "Inspect",
  };
  const refused = { message: /read-only session cannot run a subagent in an isolated worktree/ };
  await assert.rejects(controller.extensionRuntime.start({ ...request, profile: "explore", isolation: "worktree" }), refused);
  await assert.rejects(controller.extensionRuntime.resume({ ...request, sessionId: "child" }), refused);
});

test("queued ownership is exposed only while a live run is waiting", (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  globalThis.__piSubagentRuns = new Map([["queued", { run: { status: "queued" } }], ["running", { run: { status: "running" } }],]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });

  assert.equal(isSubagentQueued("queued"), true);
  assert.equal(isSubagentQueued("running"), false);
  assert.equal(isSubagentQueued("missing"), false);
});

function completedRun(overrides = {}) {
  return {
    sessionId: "child", sessionPath: "/tmp/child.jsonl", parentSessionId: "parent", parentToolCallId: "call-1", profile: "explore",
    description: "Inspect code", task: "Inspect", runInBackground: true, status: "completed", createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z", result: "Done", ...overrides,
  };
}

function installPendingWave(t, run, ...others) {
  const previousWaves = globalThis.__piSubagentWaves;
  const previousParents = globalThis.__piSubagentDeliveries;
  const results = new Map([run, ...others].map((r) => [`${r.sessionId}\0${r.parentToolCallId}`, r]));
  globalThis.__piSubagentWaves = new Map([["wave", { parentSessionId: run.parentSessionId, members: [...results.keys()], results, pending: 0 }]]);
  globalThis.__piSubagentDeliveries = new Map();
  t.after(() => { globalThis.__piSubagentWaves = previousWaves; globalThis.__piSubagentDeliveries = previousParents; });
}

test("terminal result consumption suppresses the later parent notification", (t) => {
  const run = completedRun();
  installPendingWave(t, run);
  const sent = [];
  let parentRunning = true;
  const controller = mkController({
    getSession: () => (mkWrapper({ sendCustomMessage: (...args) => { sent.push(args); return Promise.resolve(); } }, { isRunning: () => parentRunning, })),
    });

  assert.equal(controller.flushParentNotifications("parent"), false);
  assert.equal(controller.extensionRuntime.consume("parent", run), true);
  parentRunning = false;
  assert.equal(controller.flushParentNotifications("parent"), false);
  assert.deepEqual(sent, []);
});

test("a failed background run retains cleanup and failure notes without a partial preview", (t) => {
  const run = completedRun({
    status: "failed", error: "Provider unavailable", result: "partial ".repeat(1000), worktreeCleanup: "kept", worktreePath: "/tmp/kept-checkout", worktreeCleanupError: "fatal: use --force to delete it",
  });
  installPendingWave(t, run);
  const sent = [];
  const controller = mkController({
    getSession: () => (mkWrapper({ subscribe: () => () => {}, sendCustomMessage: async (message) => { sent.push(message); } })),
    });
  controller.flushParentNotifications("parent");
  assert.match(sent[0].content, /checkout kept at \/tmp\/kept-checkout\. Automatic cleanup did not complete/);
  assert.match(sent[0].content, /failed: Provider unavailable/);
  assert.match(sent[0].content, /Use get_subagent_result/);
  assert.doesNotMatch(sent[0].content, /--force|fatal:|partial/);
});

test("failure notifications bound the error without shortening the stored result or crowding out siblings", async (t) => {
  const error = "E".repeat(400) + "x".repeat(9000);
  const failed = completedRun({ status: "failed", error, worktreeCleanup: "removed" });
  installPendingWave(t, failed, completedRun({ sessionId: "sibling", result: "Sibling report" }));
  const sent = [];
  const controller = mkController({
    getSession: () => mkWrapper({ subscribe: () => () => {}, sendCustomMessage: async (message) => { sent.push(message); } }),
  });
  controller.flushParentNotifications("parent");
  const { content } = sent[0];
  assert.match(content, /checkout removed[\s\S]*E{399}…[\s\S]*get_subagent_result[\s\S]*Sibling report/);
  assert.doesNotMatch(content, /xxxx/);
  const { subagentFinalText } = await createJiti(import.meta.url).import("./subagent-extension.ts");
  assert.ok(subagentFinalText(failed).includes(error));
});

test("a complete background report does not point the parent at get_subagent_result", (t) => {
  installPendingWave(t, completedRun({ result: "Short report." }));
  const sent = [];
  const controller = mkController({
    getSession: () => (mkWrapper({ subscribe: () => () => {}, sendCustomMessage: async (message) => { sent.push(message); } })),
    });
  controller.flushParentNotifications("parent");
  assert.match(sent[0].content, /Short report\./);
  assert.doesNotMatch(sent[0].content, /Preview truncated|get_subagent_result/);
});

test("a batch delivers whole reports or per-child lookup hints and leaves overflow pending", (t) => {
  const runs = Array.from({ length: 25 }, (_, i) => completedRun({
    sessionId: `child-${i}`, result: String.fromCharCode(65 + i).repeat(i === 3 ? 2001 : 2000),
    wrappedAtTurnLimit: i === 4,
  }));
  installPendingWave(t, ...runs);
  const sent = [];
  const controller = mkController({
    getSession: () => mkWrapper({ subscribe: () => () => {}, sendCustomMessage: async (message) => { sent.push(message); } }),
  });
  controller.flushParentNotifications("parent");
  const { content, details } = sent[0];
  assert.ok(content.length <= 6_000);
  assert.ok(content.includes(runs[0].result) && content.includes(runs[1].result));
  assert.match(content, /Session ID: child-2\nResult: 2000 characters.*get_subagent_result/);
  assert.match(content, /Session ID: child-3\nResult: 2001 characters.*get_subagent_result/);
  assert.match(content, /Session ID: child-4\n.*turn limit/);
  assert.doesNotMatch(content, /CCCC|DDDD|EEEE/);
  const pending = [...globalThis.__piSubagentWaves.get("wave").results.values()];
  assert.ok(pending.length > 0);
  assert.deepEqual([...details.sessionIds, ...pending.map((r) => r.sessionId)], runs.map((r) => r.sessionId));
});

test("a stopped parent does not receive a background notification", (t) => {
  const run = completedRun();
  installPendingWave(t, run);
  const sent = [];
  const controller = mkController({
    getSession: () => (mkWrapper({ sendCustomMessage: (...args) => { sent.push(args); return Promise.resolve(); } }, {
      canStartBackgroundFollowUp: () => false,
      })),
    });

  assert.equal(controller.flushParentNotifications("parent"), false);
  assert.deepEqual(sent, []);
  assert.equal(globalThis.__piSubagentWaves.get("wave").results.size, 1);
});

test("a closed parent drops only the in-memory notification copy", (t) => {
  const run = completedRun();
  installPendingWave(t, run);
  globalThis.__piSubagentWaves.get("wave").pending = 1;
  const controller = mkController();

  assert.equal(controller.flushParentNotifications("parent"), false);
  assert.equal(globalThis.__piSubagentWaves.size, 0);
});

test("a notification failure restores results that never reached the parent session", async (t) => {
  const run = completedRun();
  installPendingWave(t, run);
  const previousConsoleError = console.error;
  console.error = () => {};
  t.after(() => { console.error = previousConsoleError; });
  const controller = mkController({
    getSession: () => (mkWrapper({
        subscribe: () => () => {}, sessionManager: { getEntries: () => [] }, sendCustomMessage: () => Promise.reject(new Error("delivery failed")),
      })),
    });

  controller.flushParentNotifications("parent");
  await new Promise(setImmediate);
  assert.equal(globalThis.__piSubagentWaves.get("wave").results.size, 1);
  assert.equal(globalThis.__piSubagentDeliveries.size, 0);
});

test("a rejected notification is not restored after its custom message was recorded", async (t) => {
  const run = completedRun();
  installPendingWave(t, run);
  const entries = [];
  const previousConsoleError = console.error;
  console.error = () => {};
  t.after(() => { console.error = previousConsoleError; });
  const controller = mkController({
    getSession: () => (mkWrapper({
        subscribe: () => () => {}, sessionManager: { getEntries: () => entries },
        sendCustomMessage: (message) => {
          entries.push({ type: "custom_message", customType: message.customType, details: message.details });
          return Promise.reject(new Error("notification run failed"));
        },
      })),
    });

  controller.flushParentNotifications("parent");
  await new Promise(setImmediate);
  assert.equal(globalThis.__piSubagentWaves.size, 0);
});

test("an idle parent receives one bounded notice while its notification run is active", async (t) => {
  const run = completedRun({ status: "failed", error: "stream_read_error", result: "x".repeat(10_000) });
  installPendingWave(t, run);
  const sent = [];
  let finishDelivery;
  let parentRunning = false;
  const controller = mkController({
    getSession: () => (mkWrapper({
        subscribe: () => () => {},
        sendCustomMessage: (...args) => {
          sent.push(args);
          parentRunning = true;
          return new Promise((resolve) => { finishDelivery = () => { parentRunning = false; resolve(); }; });
        },
      }, { isRunning: () => parentRunning })),
    });

  assert.equal(controller.flushParentNotifications("parent"), true);
  assert.equal(controller.flushParentNotifications("parent"), false);
  assert.equal(sent.length, 1);
  assert.ok(sent[0][0].content.length <= 6_000);
  assert.match(sent[0][0].content, /Session ID: child/);
  assert.match(sent[0][0].content, /failed: stream_read_error/);
  assert.doesNotMatch(sent[0][0].content, /Output before the failure:|xxxx/);
  assert.match(sent[0][0].content, /Use get_subagent_result/);
  assert.deepEqual(sent[0][0].details.results, [{ sessionId: "child", parentToolCallId: "call-1" }]);

  finishDelivery();
  await new Promise(setImmediate);
  assert.equal(sent.length, 1);
});

test("model-facing result access is scoped to the parent session", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  const run = completedRun();
  globalThis.__piSubagentRuns = new Map([[run.sessionId, { run }]]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  const controller = mkController();

  assert.equal(await controller.extensionRuntime.get("parent", "child"), run);
  await assert.rejects( controller.extensionRuntime.get("other-parent", "child"), /does not belong to this parent session/);
});

test("model-facing steering explains why a message was not delivered", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  globalThis.__piSubagentRuns = new Map([
    ["queued", { run: completedRun({ sessionId: "queued", status: "queued" }) }],
    ["done", { run: completedRun({ sessionId: "done" }) }],
  ]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  const parentEntries = [{
    type: "message",
    message: { role: "toolResult", details: { kind: "pi-web-subagent", sessionId: "done", profile: "explore", description: "Inspect code" } },
  }];
  const controller = mkController({
    getSession: (id) => (id === "parent" ? { inner: { sessionManager: { getEntries: () => parentEntries } } } : undefined),
    });

  await assert.rejects(controller.extensionRuntime.steer("parent", "queued", "focus"), /queued and has not started/);
  assert.equal((await controller.extensionRuntime.steer("parent", "done", "focus")).result, "Done");
  await assert.rejects(controller.extensionRuntime.steer("parent", "done", " "), /message is required/);
  await assert.rejects(controller.extensionRuntime.resume({
    sessionId: "queued", parentContext: { sessionManager: { getSessionId: () => "parent" } },
  }), /steer_subagent.*get_subagent_result/);
  await assert.rejects(controller.extensionRuntime.steer("parent", "dnoe", "focus"), /Subagent not found: dnoe[\s\S]*- done: Inspect code \(explore\)/);
});

test("model-facing abort stops a live run, waits for its settled state, and leaves finished runs alone", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  let settle;
  const live = { run: completedRun({ status: "running" }), abortRequested: false, completion: new Promise((resolve) => { settle = resolve; }) };
  globalThis.__piSubagentRuns = new Map([
    ["child", live],
    ["done", { run: completedRun({ sessionId: "done" }) }],
    ["other", { run: completedRun({ sessionId: "other", parentSessionId: "someone-else", status: "running" }) }],
  ]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  let aborted = 0;
  const controller = mkController({
    getSession: (id) => (id === "child"
      ? { isAlive: () => true, isRunning: () => true, inner: { abort: async () => { aborted += 1; settle(completedRun({ status: "aborted" })); } } }
      : id === "parent" ? { inner: { sessionManager: { getEntries: () => [] } } } : undefined),
    });

  const stopped = await controller.extensionRuntime.abort("parent", "child");
  assert.deepEqual([stopped.run.status, stopped.alreadySettled], ["aborted", false]);
  assert.equal(live.abortRequested, true);
  assert.equal(aborted, 1);
  const done = await controller.extensionRuntime.abort("parent", "done");
  assert.deepEqual([done.run.status, done.alreadySettled], ["completed", true]);
  await assert.rejects(controller.extensionRuntime.abort("parent", "other"), /does not belong/);
  await assert.rejects(controller.extensionRuntime.abort("parent", "missing"), /Subagent not found: missing/);
});

test("the skill catalog message lists model-invocable skills for a child that can read them", () => {
  const skills = [
    { name: "review", description: "Review code", filePath: "/s/review/SKILL.md", baseDir: "/s/review", disableModelInvocation: false },
    { name: "manual", description: "Manual only", filePath: "/s/manual/SKILL.md", baseDir: "/s/manual", disableModelInvocation: true },
  ];
  const child = (tools, list = skills) => ({ getActiveToolNames: () => tools, resourceLoader: { getSkills: () => ({ skills: list }) } });
  const message = subagentSkillCatalogMessage(child(["read", "grep"]));
  assert.match(message, /^Skill catalog for the task above/);
  assert.match(message, /<location>\/s\/review\/SKILL\.md<\/location>/);
  assert.doesNotMatch(message, /manual/);
  assert.match(subagentSkillCatalogMessage(child(["bash"])), /Use bash to load/);
  assert.equal(subagentSkillCatalogMessage(child(["grep"])), undefined);
  assert.equal(subagentSkillCatalogMessage(child(["read"], [skills[1]])), undefined);
});

test("model-facing abort returns within its deadline when the child never goes idle", async (t) => {
  const previousRuns = globalThis.__piSubagentRuns;
  globalThis.__piSubagentRuns = new Map([["child", { run: completedRun({ status: "running" }), abortRequested: false, completion: new Promise(() => {}) }]]);
  t.after(() => { globalThis.__piSubagentRuns = previousRuns; });
  const controller = mkController({
    getSession: (id) => (id === "child" ? { isAlive: () => true, isRunning: () => true, inner: { abort: () => new Promise(() => {}) } } : undefined),
    abortSettleWaitMs: 10,
  });
  const result = await controller.extensionRuntime.abort("parent", "child");
  assert.deepEqual([result.run.status, result.alreadySettled], ["running", false]);
});

test("live ordinary sessions skip disk lookup without caching their identity", async () => {
  const entries = [];
  let running = false;
  const controller = mkController({
    getSession: () => (mkWrapper({ sessionManager: { getEntries: () => entries } }, {
      isRunning: () => running, sessionFile: "/unused/live-session.jsonl",
      })),
    resolveSessionPath: async () => { throw new Error("live lookup must not read disk"); },
    });

  assert.equal(await controller.get("live-identity-test"), null);
  assert.equal(await controller.get("live-identity-test"), null);
  entries.push({
    type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "parent", parentSessionPath: "/unused/parent.jsonl" },
  });
  running = true;
  assert.equal((await controller.get("live-identity-test")).status, "running");
  entries.push({ type: "custom", customType: "pi-web:subagent-result", data: { version: 1, status: "completed", result: "Done" }, });
  running = false;
  assert.equal((await controller.extensionRuntime.get("parent", "live-identity-test")).result, "Done");
  await assert.rejects(controller.extensionRuntime.get("other-parent", "live-identity-test"), /does not belong to this parent session/);
});

test("cold, disposed and closing sessions retain subagent recovery from disk", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-subagent-lookup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionPath = join(dir, "child.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: "disk-identity-test", cwd: dir, timestamp },
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
      data: { version: 1, parentSessionId: "parent", parentSessionPath: join(dir, "parent.jsonl") },
    },
  ];
  const closing = {
    isAlive: () => true, isClosing: () => true, isRunning: () => false, sessionFile: sessionPath,
    inner: { sessionManager: { getEntries: () => [] } },
  };
  let diskLookups = 0;
  // First recover an interrupted run, then a persisted final result.
  for (const expectedStatus of ["interrupted", "completed"]) {
    if (expectedStatus === "completed") entries.push({
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp,
      data: { version: 1, status: "completed", result: "Persisted answer" },
    });
    await writeFile(sessionPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    for (const wrapper of [undefined, { ...closing, isAlive: () => false }, closing]) {
      const controller = mkController({ getSession: () => wrapper, resolveSessionPath: async () => { diskLookups += 1; return sessionPath; }, });
      const run = await controller.get("disk-identity-test");
      assert.equal(run.parentSessionId, "parent");
      assert.equal(run.status, expectedStatus);
      assert.equal(run.result, expectedStatus === "completed" ? "Persisted answer" : undefined);
    }
  }
  assert.equal(diskLookups, 6);
});

test("a terminal child UI message resumes through the managed runtime", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-subagent-ui-resume-"));
  const childPath = join(dir, "child.jsonl");
  await writeFile(childPath, "");
  const previousRuns = globalThis.__piSubagentRuns;
  const previousQueue = globalThis.__piSubagentQueue;
  const previousWaves = globalThis.__piSubagentWaves;
  const previousClaims = globalThis.__piSubagentResumeClaims;
  const previousParents = globalThis.__piSubagentDeliveries;
  globalThis.__piSubagentRuns = new Map();
  globalThis.__piSubagentQueue = undefined;
  globalThis.__piSubagentWaves = new Map();
  globalThis.__piSubagentResumeClaims = new Set();
  globalThis.__piSubagentDeliveries = new Map();
  t.after(async () => {
    for (const wave of globalThis.__piSubagentWaves?.values() ?? []) {
      if (wave.notifyTimer) clearTimeout(wave.notifyTimer);
    }
    globalThis.__piSubagentRuns = previousRuns;
    globalThis.__piSubagentQueue = previousQueue;
    globalThis.__piSubagentWaves = previousWaves;
    globalThis.__piSubagentResumeClaims = previousClaims;
    globalThis.__piSubagentDeliveries = previousParents;
    await rm(dir, { recursive: true, force: true });
  });

  const entries = [
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/parent.jsonl", parentToolCallId: "original-call",
        profile: "general-purpose", description: "Continue child", task: "Original task", runInBackground: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    },
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp: "2026-01-01T00:01:00.000Z",
      data: { version: 1, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "Original result" },
    },
  ];
  let nextId = 0;
  const manager = {
    getEntries: () => entries,
    appendCustomEntry(customType, data) {
      entries.push({ type: "custom", customType, data, id: `new-${++nextId}`, parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString() });
    },
  };
  const childInner = {
    sessionManager: manager, agent: { state: { messages: [] }, shouldStopAfterTurn: undefined },
    async prompt(task) {
      assert.equal(task, "continue cleanly");
      entries.push({ type: "message", id: `new-${++nextId}`, parentId: entries.at(-1)?.id, message: assistant([{ type: "text", text: "FOLLOWUP" }]) });
    },
  };
  const child = mkWrapper(childInner, { sessionFile: childPath, cwd: dir, waitUntilReady: async () => {}, shutdown: async () => {}, });
  let parentRunning = true;
  const parentNotifications = [];
  const parent = mkWrapper({
      subscribe: () => () => {}, sessionManager: { getSessionId: () => "parent", getBranch: () => [] },
      sendCustomMessage(message) {
        parentNotifications.push(message);
        parentRunning = true;
        return Promise.resolve().finally(() => { parentRunning = false; });
      },
    }, { sessionFile: "/tmp/parent.jsonl", isRunning: () => parentRunning, waitUntilReady: async () => {}, shutdown: async () => {} });
  const controller = mkController({
    getSession: (id) => id === "child" ? child : id === "parent" ? parent : undefined,
    resolveSessionPath: async (id) => id === "child" ? childPath : null,
    });

  const original = completedRun({ parentToolCallId: "original-call", result: "old".repeat(1000), worktreeCleanup: "removed" });
  const key = "child\0original-call";
  globalThis.__piSubagentWaves.set("previous", { parentSessionId: "parent", members: [key], results: new Map([[key, original]]), pending: 0 });
  // A failed handoff must restore the old report as historical even if resume happened in flight.
  const delivery = Promise.withResolvers();
  const deliver = parent.inner.sendCustomMessage;
  parent.inner.sendCustomMessage = () => delivery.promise;
  parent.inner.sessionManager.getEntries = () => [];
  parentRunning = false;
  controller.flushParentNotifications("parent");
  assert.equal(globalThis.__piSubagentWaves.has("previous"), false);
  parentRunning = true;
  const pending = completedRun({ parentToolCallId: "pending-call", result: "Short prior report" });
  const pendingKey = "child\0pending-call";
  globalThis.__piSubagentWaves.set("pending", { parentSessionId: "parent", members: [pendingKey], results: new Map([[pendingKey, pending]]), pending: 0 });
  const sent = await controller.sendUiMessage("child", "  continue cleanly  ");
  parent.inner.sendCustomMessage = deliver;
  t.mock.method(console, "error", () => {});
  delivery.reject(new Error("delivery failed"));
  await new Promise(setImmediate);
  assert.equal(sent.action, "resumed");
  for (let index = 0; index < 10 && !entries.some((entry) => (
    entry.customType === "pi-web:subagent-result" && entry.data?.result === "FOLLOWUP"
  )); index += 1) {
    await new Promise(setImmediate);
  }
  const resumedMetadata = [...entries].reverse().find((entry) => entry.customType === "pi-web:subagent");
  const resumedResult = [...entries].reverse().find((entry) => entry.customType === "pi-web:subagent-result");
  assert.match(resumedMetadata.data.parentToolCallId, /^ui:/);
  assert.equal(resumedResult.data.status, "completed");
  assert.equal(resumedResult.data.result, "FOLLOWUP");

  parentRunning = false;
  assert.equal(controller.flushParentNotifications("parent"), true);
  assert.equal(parentNotifications.length, 1);
  assert.equal(parentNotifications[0].content.match(/Earlier run: superseded/g)?.length, 2);
  assert.match(parentNotifications[0].content, /Short prior report/);
  assert.match(parentNotifications[0].content, /checkout removed/);
  assert.match(parentNotifications[0].content, /FOLLOWUP/);
  assert.doesNotMatch(parentNotifications[0].content, /get_subagent_result|oldold/);
  assert.match(parentNotifications[0].content, /Resumed run:.*supersedes any earlier report/);
  assert.equal(sent.run.resumed, true);

  // A non-isolated child whose folder is gone must not run there.
  child.cwd = join(dir, "removed-folder");
  childInner.prompt = async () => assert.fail("must not prompt in a missing folder");
  await controller.sendUiMessage("child", "continue again");
  const isFailed = (entry) => entry.customType === "pi-web:subagent-result" && /does not exist/.test(entry.data?.error ?? "");
  for (let index = 0; index < 10 && !entries.some(isFailed); index += 1) {
    await new Promise(setImmediate);
  }
  assert.ok(entries.some(isFailed), JSON.stringify(entries.at(-1)));
});

test("a background report announces that it is not a user message (#875)", (t) => {
  // Pi's `convertToLlm` replays a `custom` message as a plain user turn, so a
  // background report without this marker is read as user intent — and a
  // compaction pass then files it under Goal / Constraints.
  const header = getSubagentNotificationHeader();
  assert.ok(header.includes("not a message from the user"));

  const run = completedRun({ result: "Parser is in lib/parser.ts" });
  installPendingWave(t, run);
  const sent = [];
  const controller = mkController({
    getSession: () => (mkWrapper({ subscribe: () => () => {}, sendCustomMessage: (...args) => { sent.push(args); return Promise.resolve(); } }, {
      canStartBackgroundFollowUp: () => true,
      })),
    });

  controller.flushParentNotifications("parent");

  const delivered = sent.find(([message]) => message.customType === "pi-web:subagent-notification");
  assert.ok(delivered, "the report must be delivered");
  const text = delivered[0].content;
  assert.ok(text.startsWith(header), "the marker must lead the message");
  assert.ok(text.includes("Parser is in lib/parser.ts"), "the report body must survive");
  assert.doesNotMatch(text, /Resumed run|supersedes/);
});

test("parseSubagentModel tries a slash-containing bare id only after an exact provider/id miss", () => {
  const gateway = { provider: "gateway", id: "zai/glm-5" };
  const router = { provider: "openrouter", id: "anthropic/claude-sonnet" };
  const zai = { provider: "zai", id: "glm-5" };
  const twin = { provider: "other", id: "zai/glm-5" };
  assert.deepEqual(parseSubagentModel([gateway, router], "zai/glm-5:high"), { model: gateway, thinking: "high" });
  assert.deepEqual(parseSubagentModel([gateway, router], "anthropic/claude-sonnet"), { model: router });
  assert.deepEqual(parseSubagentModel([gateway, twin, zai], "zai/glm-5"), { model: zai });
  assert.throws(() => parseSubagentModel([gateway, twin], "zai/glm-5"), /ambiguous.*gateway\/zai\/glm-5, other\/zai\/glm-5/);
});

test("parseSubagentModel resolves within the given models, accepts thinking suffixes, and lists choices on a miss", () => {
  const opus = { provider: "claude", id: "claude-opus-5-5" };
  const twin = { provider: "other", id: "claude-opus-5-5" };
  assert.deepEqual(parseSubagentModel([opus], "claude/claude-opus-5-5"), { model: opus });
  assert.deepEqual(parseSubagentModel([opus], "claude-opus-5-5:medium"), { model: opus, thinking: "medium" });
  assert.deepEqual(parseSubagentModel([opus], undefined), {});
  assert.throws(() => parseSubagentModel([opus, twin], "claude-opus-5-5"), /ambiguous/);
  assert.throws(() => parseSubagentModel([opus], "other/claude-opus-5-5"), /not found.*from: claude\/claude-opus-5-5/);
  assert.throws(
    () => parseSubagentModel([opus], "claude-opus-5-5-medium"),
    /not found: claude-opus-5-5-medium.*from: claude\/claude-opus-5-5.*thinking parameter/,
  );
});

// Extension tool contract
{
  const { createSubagentExtension, preferPiWebSubagentExtension, subagentFinalText } = await createJiti(import.meta.url).import("./subagent-extension.ts");

  const ONE_PROFILE = [{ name: "explore", description: "Inspect", enabled: true, tools: [] }];

  async function loadTools(runtime, getProfiles = () => ONE_PROFILE, isEnabled = () => true) {
    const tools = new Map();
    const sent = [];
    let onToolResult;
    let onBeforeAgentStart;
    const extension = createSubagentExtension(runtime, getProfiles, isEnabled);
    await extension.factory({
      registerTool(tool) { tools.set(tool.name, tool); },
      sendMessage(message, options) { sent.push({ message, options }); },
      on(event, handler) { if (event === "tool_result") onToolResult = handler; if (event === "before_agent_start") onBeforeAgentStart = handler; },
    });
    return { tools, sent, onToolResult, onBeforeAgentStart };
  }

  function toolResultFlag(onToolResult, toolName, result) {
    return onToolResult({ type: "tool_result", toolName, toolCallId: "call", input: {}, content: result.content, details: result.details, isError: false });
  }

  function run(overrides = {}) {
    return {
      sessionId: "child-session", sessionPath: "/tmp/child.jsonl", parentSessionId: "parent-session", parentToolCallId: "tool-call",
      profile: "explore", description: "Find parser", task: "Find the parser", runInBackground: false, status: "running",
      createdAt: "2026-01-01T00:00:00.000Z", ...overrides,
    };
  }

  const parentEntries = [{
    type: "message",
    message: {
      role: "toolResult",
      details: { kind: "pi-web-subagent", sessionId: "3f4d26b1-1e50-4638-bc28-9da495b6db74", profile: "explore", description: "Audit input" },
    },
  }];
  const parentContext = { sessionManager: { getSessionId: () => "parent-session", getEntries: () => parentEntries } };

  function executeTool(tool, params, signal) { return tool.execute("call", params, signal, undefined, parentContext); }

  test("isolated foreground results include recorded cleanup outcomes without raw git advice", async () => {
    for (const cleanup of [
      { worktreeCleanup: "removed" },
      { worktreeCleanup: "removed", worktreeBranch: "saved-work" },
      { worktreeCleanup: "missing" },
      { worktreeCleanup: "kept", worktreePath: "/tmp/kept", worktreeCleanupError: "fatal: use --force to delete it" },
    ]) {
      const finished = run({ status: "completed", result: "Done", ...cleanup });
      const { tools } = await loadTools({ async start() { return { run: run(), completion: Promise.resolve(finished) }; }, });
      const result = await executeTool(tools.get("Agent"), { subagent_type: "explore", prompt: "test", description: "test", run_in_background: false });
      assert.ok(result.content[0].text.startsWith(subagentFinalText(finished)));
      assert.match(result.content[0].text, cleanup.worktreeCleanup === "kept"
        ? /cleanup failed; checkout kept at \/tmp\/kept\. Automatic cleanup did not complete/
        : cleanup.worktreeCleanup === "missing" ? /checkout already missing; change state unknown.*Check repository branches/
        : cleanup.worktreeBranch ? /changes committed to branch saved-work; checkout removed/ : /no changes; checkout removed/);
      assert.doesNotMatch(result.content[0].text, /--force|fatal:|uncommitted files/);
      for (const status of ["failed", "aborted", "interrupted"]) {
        assert.ok(subagentFinalText({ ...finished, status }).startsWith("[Isolated worktree:"));
      }
    }
    assert.equal(subagentFinalText(run({ status: "completed", result: "Legacy", isolation: "worktree" })), "Legacy");
    assert.equal(subagentFinalText(run({ status: "running", worktreeCleanup: "removed" })), "Subagent child-session is running.");
  });

  test("integrated extension exposes the legacy-compatible tool names", async () => {
    const tools = new Map();
    const extension = createSubagentExtension({
      async start(request) {
        const running = {
          sessionId: "child-session", sessionPath: "/tmp/child.jsonl", parentSessionId: "parent-session", parentToolCallId: request.parentToolCallId,
          profile: request.profile, description: request.description, task: request.task, runInBackground: true, status: "running",
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        return { run: running, completion: Promise.resolve({...running, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "Done", }) };
      },
      async get() { return null; }, async steer() {},
    }, () => ONE_PROFILE);
    await extension.factory({ registerTool(tool) { tools.set(tool.name, tool); }, sendMessage() {}, on() {}, });

    assert.deepEqual([...tools.keys()], ["Agent", "get_subagent_result", "steer_subagent", "abort_subagent"]);
    for (const tool of tools.values()) assert.equal(tool.exposure, "model-only");
    const result = await tools.get("Agent").execute(
      "tool-call",
      { subagent_type: "explore", prompt: "Find the parser", input_files: ["docs/parser.md"], description: "Find parser", run_in_background: true },
      undefined,
      undefined,
      { sessionManager: { getSessionId: () => "parent-session" } },
    );
    assert.equal(result.details.kind, "pi-web-subagent");
    assert.equal(result.details.sessionId, "child-session");
  });

  test("an omitted subagent_type defaults to general-purpose only while it is enabled", async () => {
    const started = [];
    const runtime = {
      async start(request) { started.push(request.profile); throw new Error("stop here"); }, async get() { return null; }, async steer() {},
    };
    let profiles = [{ ...ONE_PROFILE[0], name: "general-purpose" }, ...ONE_PROFILE];
    const tools = new Map();
    await createSubagentExtension(runtime, () => profiles).factory({ registerTool(tool) { tools.set(tool.name, tool); }, sendMessage() {}, on() {} });
    const call = () => tools.get("Agent").execute("call", { prompt: "Do it", description: "Do" }, undefined, undefined, { sessionManager: { getSessionId: () => "parent" } });
    await assert.rejects(call(), /stop here/);
    assert.deepEqual(started, ["general-purpose"]);
    profiles = [{ ...ONE_PROFILE[0], name: "General-Purpose" }, ...ONE_PROFILE];
    await assert.rejects(call(), /stop here/);
    assert.deepEqual(started, ["general-purpose", "General-Purpose"]);

    profiles = ONE_PROFILE;
    await assert.rejects(call(), /subagent_type is required: general-purpose is disabled\. Available types: explore\./);
    assert.deepEqual(started, ["general-purpose", "General-Purpose"]);
  });

  test("integrated extension registers no tools while its feature is disabled", async () => {
    let enabled = false;
    const runtime = { async start() { throw new Error("unused"); }, async get() { return null; }, async steer() {} };
    let profiles = ONE_PROFILE;
    const extension = createSubagentExtension(runtime, () => profiles, () => enabled);
    const disabledTools = new Map();
    await extension.factory({ registerTool(tool) { disabledTools.set(tool.name, tool); }, on() {} });
    assert.deepEqual([...disabledTools], []);

    enabled = true;
    const enabledTools = new Map();
    await extension.factory({ registerTool(tool) { enabledTools.set(tool.name, tool); }, on() {} });
    assert.deepEqual([...enabledTools.keys()], ["Agent", "get_subagent_result", "steer_subagent", "abort_subagent"]);

    profiles = [{ name: "explore", enabled: false, tools: [] }];
    const noProfileTools = new Map();
    await extension.factory({ registerTool(tool) { noProfileTools.set(tool.name, tool); }, on() {} });
    assert.deepEqual([...noProfileTools], []);
  });

  test("Agent tool description lists enabled effective profiles and refreshes when its factory reloads", async () => {
    const runtime = { async start() { throw new Error("unused"); }, async get() { return null; }, async steer() {} };
    let profiles = [
      {
        name: "explore", displayName: "Explore", description: "Inspect the codebase", systemPrompt: "Explore", tools: ["read", "grep"], inheritContext: false, runInBackground: false, enabled: true, scope: "builtin",
      },
      {
        name: "disabled-agent", displayName: "Disabled agent", description: "Must stay hidden", systemPrompt: "Disabled", tools: [], model: "provider/hidden", inheritContext: false, runInBackground: false, enabled: false, scope: "project",
      },
    ];
    const extension = createSubagentExtension(runtime, () => profiles);

    const firstTools = new Map();
    await extension.factory({ registerTool(tool) { firstTools.set(tool.name, tool); }, sendMessage() {}, on() {} });
    const first = firstTools.get("Agent");
    assert.match(first.description, /- explore: Inspect the codebase \(Tools: read, grep; Parent context: none\)/);
    assert.doesNotMatch(first.description, /disabled-agent|Must stay hidden/);
    assert.match(first.parameters.properties.subagent_type.description, /Available types: explore/);

    profiles = [{
      name: "reviewer", displayName: "Reviewer", description: "Review a change", systemPrompt: "Review", tools: [], model: "provider/review-model",
      thinking: "medium", inheritContext: true, runInBackground: false, enabled: true, scope: "project",
    }];
    const reloadedTools = new Map();
    await extension.factory({ registerTool(tool) { reloadedTools.set(tool.name, tool); }, sendMessage() {}, on() {} });
    const reloaded = reloadedTools.get("Agent");
    assert.match(reloaded.description, /- reviewer: Review a change \(Tools: none; Default model: provider\/review-model; Default thinking: medium; Parent context: chat text\)/);
    assert.doesNotMatch(reloaded.description, /explore/);
    assert.match(reloaded.parameters.properties.subagent_type.description, /Available types: reviewer/);
    assert.match(reloaded.parameters.properties.thinking.description, /Omit to use the profile's default thinking/);
  });

  test("integrated extension removes a legacy extension that owns the same tools", () => {
    const host = { path: "<inline:pi-web-subagents>", tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}]]) };
    const legacy = { path: "/tmp/pi-subagents/index.ts", tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}]]) };
    const other = { path: "/tmp/other.ts", tools: new Map([["search", {}]]) };
    const lookalike = {
      path: "/tmp/unrelated/index.ts", tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}], ["custom", {}]]),
    };
    const result = preferPiWebSubagentExtension({
      extensions: [legacy, lookalike, host, other], errors: [{ path: legacy.path, error: "duplicate" }, { path: other.path, error: "other" }],
    });

    assert.deepEqual(result.extensions.map((extension) => extension.path), [lookalike.path, host.path, other.path]);
    assert.deepEqual(result.errors.map((error) => error.path), [other.path]);
  });

  test("integrated extension removes recognized legacy extensions with any reserved tool", () => {
    const host = { path: "<inline:pi-web-subagents>", tools: new Map([["Agent", {}], ["get_subagent_result", {}], ["steer_subagent", {}]]) };
    for (const toolName of ["Agent", "get_subagent_result", "steer_subagent"]) {
      const legacy = { path: "/tmp/pi-subagents/index.ts", tools: new Map([[toolName, {}], ["other", {}]]) };
      const result = preferPiWebSubagentExtension({
        extensions: [legacy, host], errors: [{ path: host.path, error: `Tool "${toolName}" conflicts with ${legacy.path}`, }],
      });
      assert.deepEqual(result.extensions, [host]);
      assert.deepEqual(result.errors, []);
    }
  });

  test("foreground Agent streams updates and returns the completed result", async () => {
    const updates = [];
    let request;
    const { tools } = await loadTools({
      async start(value) {
        request = value;
        value.onUpdate(run({ status: "running" }));
        return {
          run: run(),
          completion: Promise.resolve(run({ status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "Parser is in lib/parser.ts", })),
        };
      },
      async get() { return null; }, async steer() {},
    });
    const result = await tools.get("Agent").execute(
      "tool-call",
      { subagent_type: "explore", prompt: "Find the parser", input_files: ["docs/parser.md"], description: "Find parser" },
      undefined,
      (update) => updates.push(update),
      { sessionManager: { getSessionId: () => "parent-session" } },
    );

    assert.equal(request.parentToolCallId, "tool-call");
    assert.equal(request.task, "Find the parser");
    assert.deepEqual(request.inputFiles, ["docs/parser.md"]);
    assert.equal(updates[0].details.status, "running");
    assert.equal(result.content[0].text, "Parser is in lib/parser.ts\n\n[Subagent session ID: child-session (pass as resume to continue)]");
    assert.equal(result.details.status, "completed");
    assert.equal(result.isError, undefined);
  });

  test("foreground Agent reports startup failures as thrown errors and run failures as flagged results", async () => {
    const { tools: startFailureTools } = await loadTools({
      async start() { throw new Error("profile missing"); }, async get() { return null; }, async steer() {},
    });
    await assert.rejects(executeTool(startFailureTools.get("Agent"), { subagent_type: "explore", prompt: "task", description: "desc" }), /profile missing/);

    const { tools: runFailureTools, onToolResult } = await loadTools({
      async start() { return { run: run(), completion: Promise.resolve(run({ status: "failed", error: "model failed" })) }; },
      async get() { return null; }, async steer() {},
    });
    const result = await executeTool(runFailureTools.get("Agent"), { subagent_type: "explore", prompt: "task", description: "desc" });
    assert.match(result.content[0].text, /model failed/);
    assert.equal(result.details.sessionId, "child-session");
    assert.deepEqual(toolResultFlag(onToolResult, "Agent", result), { isError: true });

    const completed = { content: [], details: { kind: "pi-web-subagent", sessionId: "x", status: "completed" } };
    assert.equal(toolResultFlag(onToolResult, "Agent", completed), undefined);
    const otherTool = { content: [], details: { kind: "pi-web-subagent", sessionId: "x", status: "failed" } };
    assert.equal(toolResultFlag(onToolResult, "steer_subagent", otherTool), undefined);
  });

  test("background Agent whose start already failed reports the failure instead of a started message", async () => {
    const failed = run({ runInBackground: true, status: "failed", error: "queue full" });
    const consumed = [];
    const { tools, onToolResult } = await loadTools({
      async start() { return { run: failed, completion: Promise.resolve(failed) }; }, async get() { return null; }, async steer() {},
      consume(parentSessionId, value) { consumed.push([parentSessionId, value.status]); },
    });
    const result = await executeTool(tools.get("Agent"), { subagent_type: "explore", prompt: "task", description: "desc", run_in_background: true });
    assert.match(result.content[0].text, /queue full/);
    assert.deepEqual(consumed, [["parent-session", "failed"]]);
    assert.deepEqual(toolResultFlag(onToolResult, "Agent", result), { isError: true });
  });

  test("Agent resume routes the prompt to the existing-session runtime", async () => {
    let resumed;
    const { tools } = await loadTools({
      async start() { throw new Error("must use resume"); },
      async resume(request) {
        resumed = request;
        return {
          run: run({ sessionId: "existing", runInBackground: false }),
          completion: Promise.resolve(run({ sessionId: "existing", status: "completed", result: "continued" })),
        };
      },
      async get() { return null; }, async steer() {},
    });
    const result = await executeTool(tools.get("Agent"), { resume: "existing", prompt: "Continue the review", description: "Continue review" });
    assert.equal(resumed.sessionId, "existing");
    assert.equal(resumed.task, "Continue the review");
    assert.match(result.content[0].text, /^continued\n\n\[Subagent session ID: existing /);
  });

  test("resume ignores model and thinking but rejects non-empty input files and isolation", async () => {
    const resumed = [];
    const { tools } = await loadTools({
      async start() { throw new Error("must not start"); },
      async resume(request) {
        resumed.push(request);
        const finished = run({ status: "completed", result: "continued" });
        return { run: finished, completion: Promise.resolve(finished) };
      },
    });
    const base = { resume: " existing ", prompt: "Continue", description: "Continue" };
    for (const params of [{ input_files: ["fact.txt"] }, { isolation: "worktree" }]) {
      await assert.rejects(executeTool(tools.get("Agent"), { ...base, ...params }), /resume/);
    }
    assert.equal(resumed.length, 0);
    for (const params of [{ model: "a/b" }, { thinking: "high" }, { model: "a/b", thinking: "high" }, { model: "", thinking: "" }]) {
      await executeTool(tools.get("Agent"), { ...base, input_files: [], isolation: "", ...params, run_in_background: false });
    }
    assert.equal(resumed.length, 4);
    for (const request of resumed) {
      assert.equal("model" in request, false);
      assert.equal("thinking" in request, false);
    }
    assert.equal(resumed[0].sessionId, "existing");
    assert.equal(resumed[0].runInBackground, false);
  });

  test("retired max_turns and inherit_context keys still validate and are ignored", async () => {
    const started = [];
    const resumed = [];
    const { tools } = await loadTools({
      async start(request) {
        started.push(request);
        const finished = run({ status: "completed", result: "ok" });
        return { run: finished, completion: Promise.resolve(finished) };
      },
      async resume(request) {
        resumed.push(request);
        const finished = run({ status: "completed", result: "ok" });
        return { run: finished, completion: Promise.resolve(finished) };
      },
    });
    const tool = tools.get("Agent");
    assert.equal("max_turns" in tool.parameters.properties, false);
    assert.equal("inherit_context" in tool.parameters.properties, false);

    // pi's agent loop validates arguments before execute(); undeclared keys pass through and are ignored.
    const legacy = { subagent_type: "explore", prompt: "Find the parser", description: "Find parser", max_turns: 8, inherit_context: true };
    await executeTool(tool, validateToolArguments(tool, { name: "Agent", arguments: legacy }));
    assert.equal(started.length, 1);
    assert.equal("maxTurns" in started[0], false);
    assert.equal("inheritContext" in started[0], false);

    await executeTool(tool, validateToolArguments(tool, {
      name: "Agent", arguments: { resume: "existing", prompt: "Continue", description: "Continue", max_turns: 1, inherit_context: true },
    }));
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].sessionId, "existing");
  });

  test("Agent exposes input_files only when an enabled profile lacks file-reading tools", async () => {
    const started = [];
    const runtime = {
      async start(request) {
        started.push(request);
        const finished = run({ status: "completed", result: "ok" });
        return { run: finished, completion: Promise.resolve(finished) };
      },
      async resume() { throw new Error("unused"); },
      async get() { return null; }, async steer() {},
    };
    const fileReadingProfiles = [
      { name: "explore", description: "Inspect", enabled: true, tools: ["read", "grep"] },
      { name: "shell", description: "Run shell", enabled: true, tools: ["bash"] },
      { name: "win", description: "Run pwsh", enabled: true, tools: ["powershell"] },
      { name: "disabled-writer", description: "Disabled", enabled: false, tools: [] },
    ];
    const { tools: hiddenTools } = await loadTools(runtime, () => fileReadingProfiles);
    const hiddenAgent = hiddenTools.get("Agent");
    assert.equal("input_files" in hiddenAgent.parameters.properties, false);
    await assert.rejects(
      executeTool(hiddenAgent, { subagent_type: "explore", prompt: "Check", description: "Check", input_files: [42] }),
      /input_files must be an array of strings/,
    );
    await executeTool(hiddenAgent, { subagent_type: "explore", prompt: "Check", description: "Check", input_files: ["a.ts"] });
    assert.deepEqual(started[0].inputFiles, ["a.ts"]);

    const mixedProfiles = [
      ...fileReadingProfiles,
      { name: "writer", description: "Draft text", enabled: true, tools: [] },
      { name: "search-only", description: "Search", enabled: true, tools: ["grep", "find"] },
    ];
    const { tools: exposedTools } = await loadTools(runtime, () => mixedProfiles);
    const exposedAgent = exposedTools.get("Agent");
    assert.equal("input_files" in exposedAgent.parameters.properties, true);
    assert.match(
      exposedAgent.parameters.properties.input_files.description,
      /Only for subagents without file-reading tools \(writer, search-only\)/,
    );
  });

  test("background Agent returns immediately without triggering a parent continuation", async () => {
    const { promise: completion, resolve: finish } = Promise.withResolvers();
    const { tools, sent } = await loadTools({
      async start() { return { run: run({ runInBackground: true }), completion }; }, async get() { return null; }, async steer() {},
    });
    const result = await executeTool(tools.get("Agent"), { subagent_type: "explore", prompt: "task", description: "desc", run_in_background: true });
    assert.match(result.content[0].text, /started in background/);
    assert.match(result.content[0].text, /delivered automatically/);
    assert.equal(sent.length, 0);

    finish(run({ runInBackground: true, status: "completed", result: "done" }));
    await completion;
    await Promise.resolve();
    assert.equal(sent.length, 0);
  });

  test("get_subagent_result covers missing, running, completed, failed, and aborted runs", async () => {
    let current = null;
    const consumed = [];
    const { tools, onToolResult } = await loadTools({
      async start() { throw new Error("unused"); }, async get() { return current; }, async steer() {},
      consume(parentSessionId, value) { consumed.push([parentSessionId, value.status]); },
    });
    const tool = tools.get("get_subagent_result");

    await assert.rejects(
      executeTool(tool, { agent_id: "3f4d26b1-1e50-4636-bc28-9da495b6db74" }),
      /not found: 3f4d26b1-1e50-4636-bc28-9da495b6db74[\s\S]*- 3f4d26b1-1e50-4638-bc28-9da495b6db74: Audit input \(explore\)/,
    );

    current = run();
    const result = await executeTool(tool, { agent_id: "child-session" });
    assert.equal(result.details.status, "running");
    assert.equal(result.content[0].text, "Subagent child-session is running.");
    assert.deepEqual(consumed, []);

    for (const [overrides, text, details, isError] of [
      [{ status: "completed", result: "done" }, "done"],
      [{ status: "completed", result: "done", wrappedAtTurnLimit: true }, /done[\s\S]*wrapped up after reaching its turn limit/, { wrappedAtTurnLimit: true }],
      [{ status: "failed", error: "boom" }, /boom/, undefined, true],
      [{ status: "failed", error: "boom", result: "report" }, /boom\n\nOutput before the failure:\nreport/],
      [{ status: "aborted", result: "partial" }, /partial[\s\S]*was stopped/],
      [{ status: "interrupted" }, /interrupted before completion/],
    ]) {
      current = run(overrides);
      const result = await executeTool(tool, { agent_id: "child-session" });
      if (typeof text === "string") assert.equal(result.content[0].text, text);
      else assert.match(result.content[0].text, text);
      if (details) assert.equal(result.details.wrappedAtTurnLimit, details.wrappedAtTurnLimit);
      if (isError) assert.deepEqual(toolResultFlag(onToolResult, "get_subagent_result", result), { isError: true });
    }
    assert.deepEqual(consumed, [
      ["parent-session", "completed"],
      ["parent-session", "completed"],
      ["parent-session", "failed"],
      ["parent-session", "failed"],
      ["parent-session", "aborted"],
      ["parent-session", "interrupted"],
    ]);
  });

  test("foreground Agent yields after timeout_ms and delegates its eventual report", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(run({ status: "completed" })));
    let deferred = 0;
    const { tools } = await loadTools({ start: async () => ({ run: run(), completion: pending.promise, deferResult: () => { deferred++; } }), });
    let result;
    const waiting = executeTool(tools.get("Agent"), { subagent_type: "explore", prompt: "task", description: "task", run_in_background: false, timeout_ms: 10 }).then((value) => { result = value; });
    await new Promise(setImmediate);
    t.mock.timers.tick(10);
    await new Promise(setImmediate);
    assert.ok(result, "foreground wait must return while the child remains pending");
    assert.equal(deferred, 1);
    assert.equal(result.details.status, "running");
    assert.match(result.content[0].text, /continues.*automatically/);
    await waiting;
  });

  test("get_subagent_result budgets even its first lookup", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const lookup = Promise.withResolvers();
    t.after(() => lookup.resolve(run()));
    const { tools } = await loadTools({ get: () => lookup.promise });
    let result;
    const waiting = executeTool(tools.get("get_subagent_result"), { agent_id: "child-session", wait: true, timeout_ms: 10 }).then((value) => { result = value; });
    await new Promise(setImmediate);
    t.mock.timers.tick(10);
    await new Promise(setImmediate);
    assert.ok(result, "first runtime.get must not escape the wait budget");
    assert.match(result.content[0].text, /10ms/);
    await waiting;
  });

  test("both wait schemas keep the millisecond bounds without a seconds-based alternative", async () => {
    const { tools } = await loadTools({});
    for (const name of ["Agent", "get_subagent_result"]) {
      const tool = tools.get(name);
      assert.equal(tool.parameters.properties.timeout_ms.minimum, 1);
      assert.equal(tool.parameters.properties.timeout_ms.maximum, 1_800_000);
      assert.equal("wait_timeout" in tool.parameters.properties, false);
      const required = name === "Agent" ? { prompt: "task", description: "task" } : { agent_id: "child" };
      for (const timeout_ms of [0, -1, 1_800_001]) {
        assert.throws(() => validateToolArguments(tool, { name, arguments: { ...required, timeout_ms } }));
      }
    }
  });

  test("later result lookups share the original deadline and timeout leaves the result unread", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const lookup = Promise.withResolvers();
    const controller = new AbortController();
    let reads = 0;
    let consumed = 0;
    const { tools } = await loadTools({ get: async () => ++reads === 1 ? run() : lookup.promise, consume: () => { consumed++; }, });
    let result;
    const waiting = executeTool(tools.get("get_subagent_result"), { agent_id: "child-session", wait: true, timeout_ms: 1000 }, controller.signal).then((value) => { result = value; });
    await new Promise(setImmediate);
    t.mock.timers.tick(500);
    await new Promise(setImmediate);
    assert.equal(reads, 2);
    t.mock.timers.tick(499);
    await new Promise(setImmediate);
    assert.equal(result, undefined);
    t.mock.timers.tick(1);
    await waiting;
    assert.match(result.content[0].text, /still running after waiting 1000ms/);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    lookup.resolve(run({ status: "completed" }));
    await new Promise(setImmediate);
    assert.equal(consumed, 0);
    assert.equal(reads, 2);
  });

  test("aborting a stalled first result lookup returns promptly and removes listeners", async () => {
    const controller = new AbortController();
    const lookup = Promise.withResolvers();
    const { tools } = await loadTools({ get: () => lookup.promise });
    const waiting = executeTool(tools.get("get_subagent_result"), { agent_id: "child-session", wait: true }, controller.signal);
    controller.abort();
    await assert.rejects(waiting, /Result wait aborted/);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    lookup.reject(new Error("late lookup failure"));
    await new Promise(setImmediate);
  });

  test("get_subagent_result wait honors abort signals", async () => {
    const { tools } = await loadTools({ async start() { throw new Error("unused"); }, async get() { return run(); }, async steer() {}, consume() {}, });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(executeTool(tools.get("get_subagent_result"), { agent_id: "child-session", wait: true }, controller.signal), /Result wait aborted/);
  });

  test("get_subagent_result wait returns a running snapshot after its timeout", async () => {
    const { tools } = await loadTools({ async start() { throw new Error("unused"); }, async get() { return run(); }, async steer() {}, consume() {}, });

    const result = await executeTool(tools.get("get_subagent_result"), { agent_id: "child-session", wait: true, timeout_ms: 5 });
    assert.equal(result.details.status, "running");
    assert.match(result.content[0].text, /still running after waiting 5ms/);
  });

  test("late steering returns the report and consumes the pending notification without resuming", async (t) => {
    const finished = completedRun({ parentSessionId: "parent-session" });
    installPendingWave(t, finished);
    const runtime = mkController().extensionRuntime;
    const { tools } = await loadTools({ ...runtime, async steer() { return finished; } });
    const result = await executeTool(tools.get("steer_subagent"), { agent_id: "child", message: "focus" });
    assert.match(result.content[0].text, /Message not delivered.*Agent resume[\s\S]*Done/);
    assert.equal(globalThis.__piSubagentWaves.size, 0);
  });

  test("steer_subagent returns success and runtime failures", async () => {
    const calls = [];
    const { tools } = await loadTools({
      async start() { throw new Error("unused"); }, async get() { return null; },
      async steer(parentSessionId, id, message) { calls.push([parentSessionId, id, message]); if (message === "fail") throw new Error("not running"); },
      consume() {},
    });
    const tool = tools.get("steer_subagent");
    const success = await executeTool(tool, { agent_id: "child-session", message: "focus" });
    assert.deepEqual(calls[0], ["parent-session", "child-session", "focus"]);
    assert.match(success.content[0].text, /queued for child-session/);

    await assert.rejects( executeTool(tool, { agent_id: "child-session", message: "fail" }), /not running/);
  });

  test("legacy preference leaves unrelated and partial-overlap extensions intact", () => {
    const host = { path: "<inline:pi-web-subagents>", tools: new Map() };
    const partial = { path: "/tmp/partial.ts", tools: new Map([["Agent", {}]]) };
    const base = { extensions: [host, partial], errors: [] };
    assert.equal(preferPiWebSubagentExtension(base), base);

    const noHost = { extensions: [partial], errors: [] };
    assert.equal(preferPiWebSubagentExtension(noHost), noHost);
  });

  test("abort_subagent stops a run without a second completion notice, and reports one already settled", async () => {
    const consumed = [];
    let next = { run: run({ status: "aborted", runInBackground: true }), alreadySettled: false };
    const { tools } = await loadTools({
      async abort(parentSessionId, id) { assert.deepEqual([parentSessionId, id], ["parent-session", "child-session"]); return next; },
      consume(parentSessionId, value) { consumed.push([parentSessionId, value.status]); },
    });
    const tool = tools.get("abort_subagent");
    const stopped = await executeTool(tool, { agent_id: "child-session" });
    assert.match(stopped.content[0].text, /stopped \(aborted\)\. To continue it, use Agent resume/);
    assert.equal(stopped.details.sessionId, "child-session");
    assert.deepEqual(consumed, [["parent-session", "aborted"]]);

    next = { run: run({ status: "aborted" }), alreadySettled: true };
    assert.match((await executeTool(tool, { agent_id: "child-session" })).content[0].text, /already aborted; nothing to stop/);

    next = { run: run({ status: "running" }), alreadySettled: false };
    assert.match((await executeTool(tool, { agent_id: "child-session" })).content[0].text, /Stop requested .* still running\. Its result will be delivered/);
    assert.equal(consumed.length, 2);
  });

  test("the delegation policy rides in its own prompt section and names enabled profiles", async () => {
    const profiles = [
      { name: "explore", enabled: true, tools: [] },
      { name: "review", enabled: true, tools: [] },
      { name: "plan", enabled: false, tools: [] },
      { name: "auditor", enabled: true, tools: [] },
    ];
    const { tools, onBeforeAgentStart } = await loadTools({}, () => profiles);
    assert.equal(tools.get("Agent").promptGuidelines, undefined);
    const ctx = { scopedModels: [], modelRegistry: { getAvailable: () => [] } };
    const active = { systemPromptOptions: { selectedTools: ["Agent"], sections: {} } };
    onBeforeAgentStart(active, ctx);
    const section = active.systemPromptOptions.sections.delegation;
    assert.match(section, /^- Agent runs a task in a fresh session that does not see this conversation/);
    assert.match(section, /`explore`: broad questions/);
    assert.match(section, /`review`: independent check/);
    assert.doesNotMatch(section, /`plan`/);
    assert.match(section, /Other subagents: `auditor`\./);
    assert.match(section, /non-overlapping files, or with isolation/);
    assert.doesNotMatch(section, /whenever possible/i);
    const disabledReview = { systemPromptOptions: { selectedTools: ["Agent"], sections: {} } };
    const { onBeforeAgentStart: onBeforeDisabledReview } = await loadTools({}, () => [
      { name: "explore", enabled: true, tools: [] },
      { name: "review", enabled: false, tools: [] },
    ]);
    onBeforeDisabledReview(disabledReview, ctx);
    assert.doesNotMatch(disabledReview.systemPromptOptions.sections.delegation, /`review`/);
    const inactive = { systemPromptOptions: { selectedTools: ["read"], sections: {} } };
    onBeforeAgentStart(inactive, ctx);
    assert.equal(inactive.systemPromptOptions.sections.delegation, undefined);
  });

  test("lists usable subagent models in the prompt only while Agent is active", async () => {
    const { onBeforeAgentStart } = await loadTools({});
    const opus = { provider: "claude", id: "claude-opus-5-5", name: "Opus 5.5" };
    const ctx = { scopedModels: [{ model: opus }], modelRegistry: { getAvailable: () => [opus, { provider: "x", id: "y" }] } };
    const active = { systemPromptOptions: { selectedTools: ["Agent"], sections: {} } };
    onBeforeAgentStart(active, ctx);
    assert.match(active.systemPromptOptions.sections.subagent_models, /- claude\/claude-opus-5-5 \(Opus 5\.5\)/);
    assert.doesNotMatch(active.systemPromptOptions.sections.subagent_models, /x\/y/);
    const inactive = { systemPromptOptions: { selectedTools: ["read"], sections: {} } };
    onBeforeAgentStart(inactive, ctx);
    assert.equal(inactive.systemPromptOptions.sections.subagent_models, undefined);
  });
}

// Completion and notifications
{
  const jiti = createJiti(import.meta.url);
  const { AgentSessionWrapper, getCompletionNotificationSuppressedRpcSessionIds } = await jiti.import("./rpc-manager.ts");
  const { createSubagentController, getSessionIdsWithUnsettledSubagents, hasUnsettledSubagents } = await jiti.import("./subagent-runtime.ts");
  const turn = () => new Promise(setImmediate);

  function family(t, { deferred = false, suppressed = false } = {}) {
    const globals = ["__piSubagentWaves", "__piSubagentDeliveries", "__piSubagentRuns", "__piPausedAutomaticFollowUps"];
    const previous = globals.map((key) => globalThis[key]);
    const run = { sessionId: "child", parentSessionId: "family-parent", parentToolCallId: "call", profile: "explore", description: "Inspect", status: "completed", result: "Done", runInBackground: true };
    const key = "child\0call";
    const wave = { parentSessionId: run.parentSessionId, members: [key], results: new Map(), pending: 1 };
    globalThis.__piSubagentWaves = new Map([["wave", wave]]);
    globalThis.__piSubagentDeliveries = new Map();
    globalThis.__piSubagentRuns = new Map();
    const listeners = new Set();
    const events = [];
    const completed = [];
    let report;
    let finishDelivery;
    const inner = {
      sessionId: run.parentSessionId, isStreaming: false, isBashRunning: false, extensionRunner: {}, agent: { state: {}, steeringQueue: { messages: [] }, followUpQueue: { messages: [] } },
      clearQueue: () => ({ steering: [], followUp: [] }),
      sessionManager: { getCwd: () => "/tmp", getEntries: () => [], getSessionName: () => undefined },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, abort: async () => {}, dispose() {}, getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
      sendCustomMessage() {
        report = () => start();
        if (deferred) return Promise.resolve(); // SDK's deferred agent_settled action.
        report();
        return new Promise((resolve) => { finishDelivery = resolve; });
      },
    };
    const controller = createSubagentController({
      getSession: () => wrapper, registerSession() {}, resolveSessionPath: async () => null, invalidateSessionList() {},
    });
    const wrapper = new AgentSessionWrapper(inner, {
      beforeAgentRunComplete: (id) => controller.flushParentNotifications(id), onAgentRunComplete: (id) => completed.push(id), suppressCompletionNotifications: suppressed,
    });
    wrapper.start();
    wrapper.onEvent((event) => events.push(event));
    t.after(() => { wrapper.destroy(); globals.forEach((name, index) => { globalThis[name] = previous[index]; }); });
    function emit(event) { for (const fn of [...listeners]) fn(event); }
    function start() { inner.isStreaming = true; emit({ type: "agent_start" }); }
    function end(aborted = false) { inner.isStreaming = false; emit({ type: "agent_settled", aborted }); }
    return { wrapper, controller, completed, events, start, end, inner, emit,
      childDone() { wave.pending = 0; wave.results.set(key, run); }, startReport() { report(); }, finishDelivery() { finishDelivery?.(); },
    };
  }

  for (const deferred of [false, true]) {
    test(`family completion waits for children and the final parent reply (deferred=${deferred})`, async (t) => {
      const f = family(t, { deferred });
      f.start(); f.end();
      assert.equal(f.wrapper.isRunning(), false, "family waiting must not change main running semantics");
      assert.deepEqual(f.completed, [], "a still-running background child holds the completion push");
      assert.equal(f.events.at(-1).subagentsActive, true, "sound/browser notice is held too");
      assert.deepEqual(getSessionIdsWithUnsettledSubagents(), ["family-parent"]);
      f.childDone();
      f.controller.flushParentNotifications("family-parent");
      await turn();
      if (deferred) {
        assert.equal((await f.wrapper.send({ type: "get_state" })).subagentsActive, true);
        f.startReport();
      }
      f.end();
      assert.deepEqual(f.completed, ["family-parent"]);
      assert.notEqual(f.events.at(-1).subagentsActive, true);
      f.finishDelivery(); await turn();
      assert.deepEqual(f.completed, ["family-parent"], "delivery resolution must not duplicate completion");
      assert.equal(hasUnsettledSubagents("family-parent"), false);
    });
  }

  test("an intermediate report cannot complete a family with another wave still active", async (t) => {
    const f = family(t);
    const run = { sessionId: "second-child", parentSessionId: "family-parent", parentToolCallId: "second-call", profile: "explore", description: "Second task", status: "completed", result: "Done" };
    const key = "second-child\0second-call";
    const wave = { parentSessionId: "family-parent", members: [key], results: new Map(), pending: 1 };
    globalThis.__piSubagentWaves.set("second-wave", wave);
    f.start(); f.end();
    f.childDone(); f.controller.flushParentNotifications("family-parent");
    f.end(); f.finishDelivery(); await turn();
    assert.deepEqual(f.completed, []);
    assert.equal(f.events.at(-1).subagentsActive, true);
    wave.pending = 0; wave.results.set(key, run);
    f.controller.flushParentNotifications("family-parent");
    f.end(); f.finishDelivery(); await turn();
    assert.deepEqual(f.completed, ["family-parent"]);
  });

  test("Stop pauses reports and children finishing cannot announce completion", async (t) => {
    const f = family(t);
    f.start();
    await f.wrapper.send({ type: "abort" });
    f.end(true);
    f.childDone();
    assert.equal(f.controller.flushParentNotifications("family-parent"), false);
    await turn();
    assert.deepEqual(f.completed, []);
    assert.equal(f.wrapper.canStartBackgroundFollowUp(), false);
    assert.ok(getCompletionNotificationSuppressedRpcSessionIds().includes("family-parent"));
    assert.equal(globalThis.__piSubagentWaves.get("wave").results.size, 1);
  });

  test("consuming a pending result removes the family hold without an automatic report", (t) => {
    const f = family(t);
    f.childDone();
    const run = globalThis.__piSubagentWaves.get("wave").results.get("child\0call");
    assert.equal(hasUnsettledSubagents("family-parent"), true);
    assert.equal(f.controller.extensionRuntime.consume("family-parent", run), true);
    assert.equal(hasUnsettledSubagents("family-parent"), false);
    f.start(); f.end();
    assert.deepEqual(f.completed, ["family-parent"]);
  });

  test("runs without subagents still announce once", (t) => {
    const f = family(t);
    globalThis.__piSubagentWaves.clear();
    f.start(); f.end(); f.end();
    assert.deepEqual(f.completed, ["family-parent"]);
    assert.notEqual(f.events.at(-1).subagentsActive, true);
  });

  test("a subagent session stays silent after its family settles", (t) => {
    const f = family(t, { suppressed: true });
    globalThis.__piSubagentWaves.clear();
    f.start(); f.end();
    assert.deepEqual(f.completed, []);
  });

  for (const busy of ["compaction", "bash"]) {
    test(`a child finishing during a ${busy} is reported once the parent is idle again`, async (t) => {
      const f = family(t);
      f.start(); f.end();
      let finishBash;
      let bash;
      if (busy === "compaction") f.inner.isCompacting = true;
      else {
        f.inner.settingsManager = { getShellPath: () => undefined };
        f.wrapper.persistCommandOnlySession = () => {};
        f.inner.executeBash = () => {
          f.inner.isBashRunning = true;
          return new Promise((resolve) => { finishBash = () => { f.inner.isBashRunning = false; resolve({ output: "", exitCode: 0 }); }; });
        };
        bash = f.wrapper.send({ type: "bash", command: "true" });
        await turn();
      }
      f.childDone();
      f.controller.flushParentNotifications("family-parent"); // parent busy: the report waits
      assert.equal(f.inner.isStreaming, false);
      if (busy === "compaction") {
        f.inner.isCompacting = false;
        f.emit({ type: "compaction_end" });
      } else {
        finishBash();
        await bash;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(f.inner.isStreaming, true, "the report reply started");
      f.end(); f.finishDelivery(); await turn();
      assert.deepEqual(f.completed, ["family-parent"]);
    });
  }

  test("an unobserved parent stays alive while its background children have not reported", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = family(t);
    f.start(); f.end();
    t.mock.timers.tick(11 * 60_000);
    assert.equal(f.wrapper.isAlive(), true, "disposal would drop the children's reports");
    f.childDone();
    globalThis.__piSubagentWaves.clear(); // reports consumed elsewhere
    t.mock.timers.tick(11 * 60_000);
    assert.equal(f.wrapper.isAlive(), false);
  });
}

// Wait and queue ownership
{
  const jiti = createJiti(import.meta.url);
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
  const { createSubagentExtension } = await jiti.import("./subagent-extension.ts");
  const { SubagentQueue } = await jiti.import("./subagent-queue.ts");
  const turn = () => new Promise(setImmediate);

  async function fixture(t, queued = false) {
    const dir = await mkdtemp(join(tmpdir(), "pi-subagent-wait-"));
    const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    await mkdir(join(dir, "agents"));
    await writeFile(join(dir, "agents", "settings.json"), JSON.stringify({ maxConcurrent: 1 }));
    const globals = ["__piSubagentRuns", "__piSubagentQueue", "__piSubagentWaves", "__piSubagentDeliveries", "__piSubagentResumeClaims"];
    const previous = globals.map((key) => globalThis[key]);
    for (const key of globals) globalThis[key] = undefined;
    const blocker = Promise.withResolvers();
    const task = Promise.withResolvers();
    t.after(async () => {
      task.resolve(); blocker.resolve();
      await turn();
      for (const wave of globalThis.__piSubagentWaves?.values() ?? []) clearTimeout(wave.notifyTimer);
      globals.forEach((key, index) => { globalThis[key] = previous[index]; });
      if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
      await rm(dir, { recursive: true, force: true });
    });
    if (queued) {
      globalThis.__piSubagentQueue = new SubagentQueue();
      globalThis.__piSubagentQueue.enqueue("parent", 1, () => blocker.promise, () => {});
    }
    const childPath = join(dir, "child.jsonl");
    await writeFile(childPath, "");
    const entries = [{ type: "custom", customType: "pi-web:subagent", id: "meta", data: {
      version: 1, parentSessionId: "parent", parentSessionPath: join(dir, "parent.jsonl"), parentToolCallId: "old-call", profile: "explore", task: "old task", description: "task", runInBackground: false, createdAt: new Date().toISOString(),
    } }, { type: "custom", customType: "pi-web:subagent-result", id: "old-result", data: {
      version: 1, status: "completed", result: "old result", completedAt: new Date().toISOString(),
    } }];
    const manager = {
      getEntries: () => entries, getSessionName: () => "task",
      appendCustomEntry(customType, data) { entries.push({ type: "custom", id: `entry-${entries.length}`, customType, data }); },
    };
    let aborts = 0;
    const child = {
      cwd: dir, sessionFile: childPath, isAlive: () => true, isClosing: () => false,
      isRunning: () => globalThis.__piSubagentRuns?.get("child")?.run.status === "running", waitUntilReady: async () => {}, shutdown: async () => {},
      inner: {
        sessionManager: manager, agent: {},
        async prompt() {
          await task.promise;
          entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" } });
        },
        async abort() { aborts++; task.resolve(); },
      },
    };
    let parentRunning = true;
    const sent = [];
    const context = { sessionManager: { getSessionId: () => "parent", getBranch: () => [], getEntries: () => [] } };
    const parent = {
      cwd: dir, isAlive: () => true, isClosing: () => false, isRunning: () => parentRunning,
      inner: { subscribe: () => () => {}, sessionManager: context.sessionManager, sendCustomMessage: async (message) => { sent.push(message); } },
    };
    const controller = createSubagentController({
      getSession: (id) => id === "parent" ? parent : id === "child" ? child : undefined, registerSession() {}, resolveSessionPath: async () => childPath, invalidateSessionList() {}, isSubagentsEnabled: () => true,
    });
    const signal = new AbortController();
    const request = { parentContext: context, parentToolCallId: "new-call", sessionId: "child", task: "task", description: "task", runInBackground: false, signal: signal.signal };
    return { controller, request, context, signal, task, blocker, sent, aborts: () => aborts,
      flush() { parentRunning = false; controller.flushParentNotifications("parent"); },
    };
  }

  for (const queued of [false, true]) {
    test(`parent Stop still aborts foreground children (queued=${queued})`, async (t) => {
      const f = await fixture(t, queued);
      const execution = await f.controller.extensionRuntime.resume(f.request);
      await turn();
      f.signal.abort();
      const result = await execution.completion;
      assert.equal(result.status, "aborted");
      assert.equal(f.aborts(), queued ? 0 : 1);
      f.flush();
      assert.deepEqual(f.sent, []);
      assert.equal(globalThis.__piSubagentWaves.size, 0);
    });

    test(`foreground timeout reports once through the wave and detaches Stop (queued=${queued})`, async (t) => {
      const f = await fixture(t, queued);
      const tools = new Map();
      let execution;
      const runtime = { ...f.controller.extensionRuntime, async resume(request) {
        execution = await f.controller.extensionRuntime.resume(request);
        return execution;
      } };
      await createSubagentExtension(runtime, () => [{ name: "explore", enabled: true, tools: [] }]).factory({
        registerTool: (tool) => tools.set(tool.name, tool), on() {},
      });
      const result = await tools.get("Agent").execute("new-call", { resume: "child", prompt: "task", description: "task", run_in_background: false, timeout_ms: 10 }, f.signal.signal, undefined, f.context);
      assert.equal(result.details.status, queued ? "queued" : "running");
      assert.match(result.content[0].text, /continues in background/);
      execution.deferResult(); // Repeated handoff must not add a wave member.
      f.signal.abort();
      f.blocker.resolve(); f.task.resolve();
      assert.equal((await execution.completion).status, "completed");
      assert.equal(f.aborts(), 0);
      f.flush();
      await turn();
      f.flush();
      assert.equal(f.sent.length, 1);
      assert.match(f.sent[0].content, /Done/);
    });
  }

  test("a result consumed after handoff is not reported again", async (t) => {
    const f = await fixture(t);
    const execution = await f.controller.extensionRuntime.resume(f.request);
    execution.deferResult();
    f.task.resolve();
    const run = await execution.completion;
    assert.equal(f.controller.extensionRuntime.consume("parent", run), true);
    f.flush();
    assert.deepEqual(f.sent, []);
  });

  test("handoff handles a completion racing the wait timer exactly once", async (t) => {
    const f = await fixture(t);
    const execution = await f.controller.extensionRuntime.resume(f.request);
    f.task.resolve();
    await execution.completion;
    execution.deferResult(); execution.deferResult();
    f.flush();
    await turn();
    f.flush();
    assert.equal(f.sent.length, 1);
  });

  test("normal foreground completion never registers an automatic report", async (t) => {
    const f = await fixture(t);
    const execution = await f.controller.extensionRuntime.resume(f.request);
    f.task.resolve();
    await execution.completion;
    f.flush();
    assert.deepEqual(f.sent, []);
    assert.equal(globalThis.__piSubagentWaves.size, 0);
  });
}

// Isolated checkout cleanup
{
  const jiti = createJiti(import.meta.url);
  const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
  const { createSubagentExtension, subagentFinalText } = await jiti.import("./subagent-extension.ts");
  const exec = promisify(execFile);
  const git = (cwd, ...args) => exec("git", ["-C", cwd, ...args]);

  for (const outcome of ["clean", "committed", "failed", "missing"]) {
    test(`isolated ${outcome} outcome reaches tools, notifications and cold file read-back`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "pi-web-cleanup-result-"));
      const globals = ["__piSubagentRuns", "__piSubagentQueue", "__piSubagentWaves", "__piSubagentDeliveries", "__piSubagentResumeClaims"];
      const previous = globals.map((key) => globalThis[key]);
      for (const key of globals) globalThis[key] = undefined;
      let checkout;
      t.after(async () => {
        for (const wave of globalThis.__piSubagentWaves?.values() ?? []) clearTimeout(wave.notifyTimer);
        globals.forEach((key, index) => { globalThis[key] = previous[index]; });
        if (checkout) await rm(checkout, { recursive: true, force: true });
        await rm(dir, { recursive: true, force: true });
      });
      await git(dir, "init", "-q");
      await git(dir, "config", "user.name", "Pi Test");
      await git(dir, "config", "user.email", "test@example.com");
      await writeFile(join(dir, "initial.txt"), "initial");
      await git(dir, "add", ".");
      await git(dir, "commit", "-qm", "initial");
      const sessionPath = join(dir, "child.jsonl");
      const timestamp = new Date().toISOString();
      const entries = [{ type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp, data: {
        version: 1, parentSessionId: "parent", parentSessionPath: join(dir, "parent.jsonl"), parentToolCallId: "old-call", profile: "explore", description: "Cleanup test", task: "test", isolation: "worktree", createdAt: timestamp, runInBackground: true,
      } }];
      const save = () => writeFileSync(sessionPath, [
        { type: "session", version: 3, id: "child", cwd: dir, timestamp }, ...entries,
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      save();
      const manager = {
        getEntries: () => entries, getSessionName: () => "Cleanup test",
        appendCustomEntry(customType, data) {
          entries.push({ type: "custom", customType, data, id: `entry-${entries.length}`, parentId: entries.at(-1).id, timestamp });
          save();
        },
      };
      const sent = [];
      const parent = {
        cwd: dir, isAlive: () => true, isClosing: () => false, isRunning: () => false,
        inner: { subscribe: () => () => {}, sendCustomMessage: async (message) => { sent.push(message); } },
      };
      let child = {
        cwd: dir, sessionFile: sessionPath, inner: { sessionManager: manager }, isAlive: () => true, isClosing: () => false, isRunning: () => false, shutdown: async () => {},
      };
      const controller = createSubagentController({
        getSession: (id) => id === "parent" ? parent : child, registerSession() {}, resolveSessionPath: async () => sessionPath, invalidateSessionList() {}, isSubagentsEnabled: () => true,
        async reopenSession(_id, _path, cwd) {
          checkout = cwd;
          child = { ...child, cwd, waitUntilReady: async () => {}, inner: {
            sessionManager: manager, agent: { state: { messages: [] } },
            async prompt() {
              if (outcome !== "clean") await writeFile(join(cwd, "child.txt"), "child changes");
              if (outcome === "missing") {
                await git(cwd, "add", "child.txt");
                await git(cwd, "commit", "-qm", "child saved its own work");
                await git(cwd, "branch", "child-saved-work");
                await git(dir, "worktree", "remove", cwd);
              }
              if (outcome === "failed") {
                await git(cwd, "config", "user.name", "");
                await git(cwd, "config", "user.email", "");
              }
              entries.push({ type: "message", id: `entry-${entries.length}`, parentId: entries.at(-1).id, timestamp,
                message: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" } });
            },
          } };
          return child;
        },
      });
      const context = { sessionManager: { getSessionId: () => "parent", getBranch: () => [], getEntries: () => [] } };
      const execution = await controller.extensionRuntime.resume({
        parentContext: context, parentToolCallId: "new-call", sessionId: "child", task: "test", description: "Cleanup test", runInBackground: true,
      });
      const run = await execution.completion;
      const text = subagentFinalText(run);
      assert.equal(run.worktreeCleanup, outcome === "failed" ? "kept" : outcome === "missing" ? "missing" : "removed");
      if (outcome === "failed") {
        await stat(checkout);
        assert.match(text, /cleanup failed; checkout kept at .*Could not commit checkout changes/);
      } else {
        await assert.rejects(stat(checkout));
        assert.equal(run.worktreePath, undefined);
        assert.match(text, outcome === "missing"
          ? /checkout already missing; change state unknown\. Check repository branches for commits/
          : outcome === "clean" ? /no changes; checkout removed/ : /changes committed to branch .*; checkout removed/);
        if (outcome === "missing") {
          assert.doesNotMatch(text, /no changes|changes committed to branch/);
          assert.equal((await git(dir, "show", "child-saved-work:child.txt")).stdout, "child changes");
        }
        if (outcome === "committed") assert.equal((await git(dir, "show", `${run.worktreeBranch}:child.txt`)).stdout, "child changes");
      }
      controller.flushParentNotifications("parent");
      assert.ok(sent[0].content.includes(text));

      // No live wrapper or run registry: get_subagent_result must recover the same note from JSONL.
      const cold = createSubagentController({ getSession: () => undefined, registerSession() {}, resolveSessionPath: async () => sessionPath, invalidateSessionList() {} });
      const tools = new Map();
      await createSubagentExtension(cold.extensionRuntime, () => [{ name: "explore", enabled: true, tools: [] }]).factory({
        registerTool: (tool) => tools.set(tool.name, tool), on() {},
      });
      const readBack = await tools.get("get_subagent_result").execute("get", { agent_id: "child" }, undefined, undefined, context);
      assert.equal(readBack.content[0].text, text);
      assert.equal(subagentFinalText(await cold.get("child")), text);
    });
  }
}
