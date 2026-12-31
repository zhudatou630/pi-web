import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir, makeJiti } from "./__fixtures__/test-helpers.mjs";

const titleAgentState = (messages) => ({ systemPrompt: "system", model: { provider: "test", id: "test-model" }, thinkingLevel: "off", tools: [], messages });

const jiti = makeJiti(import.meta.url);

// session-context-usage
const { computeSessionContextUsage, resolveModelContextWindow } = await jiti.import("./session-context-usage.ts");

const mkEntry = (id, parentId, timestamp, message) => ({ type: "message", id, parentId, timestamp, message });
const SEP_1 = "2026-09-01T00:00:00.000Z";
const JAN_1 = "2026-01-01T00:00:00.000Z";

function assistantEntry(id, parentId, usage, model = "gemini-3.8-flash", provider = "google") {
  return mkEntry(id, parentId, SEP_1, { role: "assistant", content: [{ type: "text", text: "hello" }], model, provider, usage });
}
const userEntry = (id, parentId, content = "hi") => mkEntry(id, parentId, SEP_1, { role: "user", content });

test("computeSessionContextUsage calculates tokens, contextWindow, and percent", async () => {
  const entries = [
    { type: "model_change", id: "m1", parentId: null, provider: "google", modelId: "gemini-3.8-flash" },
    userEntry("u1", "m1"),
    assistantEntry("a1", "u1", {
      input: 5000,
      output: 500,
      cacheRead: 45000,
      cacheWrite: 0,
      totalTokens: 50500,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }),
  ];

  const result = await computeSessionContextUsage(entries, "a1");
  assert.ok(result);
  assert.equal(result.tokens, 50500);
  assert.ok(result.contextWindow > 0);
  assert.ok(typeof result.percent === "number");
  assert.ok(result.percent > 0 && result.percent < 10);
});

test("computeSessionContextUsage handles compaction boundary", async () => {
  const entries = [
    { type: "model_change", id: "m1", parentId: null, provider: "google", modelId: "gemini-3.8-flash" },
    userEntry("u1", "m1"),
    assistantEntry("a1", "u1", { input: 10000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 11000, }),
    {
      type: "compaction", id: "c1", parentId: "a1", summary: "summary", tokensBefore: 11000,
      timestamp: "2026-09-01T00:01:00.000Z",
    },
  ];

  // Immediately after compaction before new assistant response, token count is unknown
  const postCompactionResult = await computeSessionContextUsage(entries, "c1");
  assert.ok(postCompactionResult);
  assert.equal(postCompactionResult.tokens, null);
  assert.equal(postCompactionResult.percent, null);
  assert.ok(postCompactionResult.contextWindow > 0);

  // After new assistant response, token count is updated
  entries.push(
    userEntry("u2", "c1"),
    assistantEntry("a2", "u2", { input: 2000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 2200, }),
  );

  const updatedResult = await computeSessionContextUsage(entries, "a2");
  assert.ok(updatedResult);
  assert.equal(updatedResult.tokens, 2200);
  assert.ok(updatedResult.percent !== null);
});

test("resolveModelContextWindow resolves known and heuristic models", async () => {
  const geminiWindow = await resolveModelContextWindow("google", "gemini-3.8-flash");
  assert.ok(geminiWindow >= 1000000);

  const customGemini = await resolveModelContextWindow("antigravity", "gemini-3.8-flash");
  assert.ok(customGemini >= 1000000);
});

// session-display-title
const {
  getForkSessionName,
  getSessionDisplayTitle,
  getSessionFirstMessagePreview,
  SESSION_FIRST_MESSAGE_PREVIEW_MAX_LENGTH,
} = await jiti.import("./session-display-title.ts");

test("named sessions keep their stored title", () => {
  assert.equal(getSessionDisplayTitle({ id: "abcdefghijkl", name: "Named", firstMessage: "ignored" }), "Named");
});

test("unnamed sessions reuse the sidebar first-message fallback", () => {
  const firstMessage = "A reasonably long first user message that should be truncated at fifty chars!!";
  assert.equal(getSessionDisplayTitle({ id: "abcdefghijkl", firstMessage, }), firstMessage.slice(0, 50));
  assert.equal(getSessionDisplayTitle({ id: "abcdefghijklmnop" }), "abcdefghijkl");
});

test("skill expansions collapse to the compact command before truncating", () => {
  const firstMessage = `<skill name="review" location="/tmp/SKILL.md">
References are relative to /tmp.

Review the diff.
</skill>`;
  assert.equal(getSessionDisplayTitle({ id: "abcdefghijkl", firstMessage }), "/skill:review");
});

test("session-list first messages are bounded after skill expansion collapse", () => {
  assert.equal(
    getSessionFirstMessagePreview("x".repeat(SESSION_FIRST_MESSAGE_PREVIEW_MAX_LENGTH + 100)),
    "x".repeat(SESSION_FIRST_MESSAGE_PREVIEW_MAX_LENGTH),
  );

  const firstMessage = `<skill name="review" location="/tmp/SKILL.md">
References are relative to /tmp.

${"large body\n".repeat(1000)}</skill>

src/main.ts`;
  assert.equal(getSessionFirstMessagePreview(firstMessage), "/skill:review src/main.ts");
});

test("preview limits do not split Unicode surrogate pairs", () => {
  const emoji = "\u{1F600}";
  const preview = getSessionFirstMessagePreview( `${"x".repeat(SESSION_FIRST_MESSAGE_PREVIEW_MAX_LENGTH - 1)}${emoji}tail`);
  assert.equal(preview, "x".repeat(SESSION_FIRST_MESSAGE_PREVIEW_MAX_LENGTH - 1));
  assert.equal(preview.isWellFormed(), true);

  const title = getSessionDisplayTitle({ id: "abcdefghijkl", firstMessage: `${"x".repeat(49)}${emoji}tail` });
  assert.equal(title, "x".repeat(49));
  assert.equal(title.isWellFormed(), true);
});

test("fork names prefix once and replace an earlier random suffix", () => {
  for (const [source, expected] of [
    [{ id: "abcdefghijkl", name: "Plan" }, /^Fork: Plan · [0-9a-f]{4}$/],
    [{ id: "abcdefghijkl", firstMessage: "hello" }, /^Fork: hello · [0-9a-f]{4}$/],
    [{ id: "abcdefghijkl", name: "Fork: Plan · abcd" }, /^Fork: Plan · [0-9a-f]{4}$/],
    [{ id: "abcdefghijkl", name: "分叉：Plan · abcd" }, /^分叉：Plan · [0-9a-f]{4}$/],
    [{ id: "abcdefghijkl", name: "Plan · abcd", parentSessionId: "origin" }, /^Fork: Plan · [0-9a-f]{4}$/],
    [{ id: "abcdefghijkl", name: "Weekly sync · 2024" }, /^Fork: Weekly sync · 2024 · [0-9a-f]{4}$/],
  ]) {
    assert.match(getForkSessionName(source, "Fork: "), expected);
  }
  const names = new Set(Array.from({ length: 8 }, () => getForkSessionName({ id: "source", name: "Plan" }, "分叉：")));
  assert.ok(names.size > 1, "repeated forks must not all share a name");
});

// session-family
const { getSessionFamily, indexSessionFamilies, listSessionFamilies, isFamilyArchived, familiesToArchive, previewSessionFamilies, markSessionFamilyRead, summarizeSubagents } = await jiti.import("./session-family.ts");

function session(id, modified, relation) {
  return {
    path: `/tmp/${id}.jsonl`,
    id,
    cwd: "/tmp",
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: id,
    ...(relation ? { relation } : {}),
  };
}

test("groups nested subagents under their main session and uses family activity for sorting", () => {
  const main = session("main", "2026-01-01T00:00:00.000Z");
  const child = session("child", "2026-01-04T00:00:00.000Z", {
    kind: "subagent", parentSessionId: "main", profile: "explore", description: "Explore", status: "completed",
  });
  const grandchild = session("grandchild", "2026-01-03T00:00:00.000Z", {
    kind: "subagent", parentSessionId: "child", profile: "review", description: "Review", status: "running",
  });
  const newerRoot = session("newer-root", "2026-01-02T00:00:00.000Z");

  const families = listSessionFamilies([main, child, grandchild, newerRoot]);
  assert.deepEqual(families.map((family) => family.root.id), ["main", "newer-root"]);
  assert.deepEqual(families[0].subagents.map((item) => item.id), ["child", "grandchild"]);
  assert.equal(getSessionFamily([main, child, grandchild], "grandchild")?.root.id, "main");
});

test("one index maps every member id to its family object, as getSessionFamily resolves it", () => {
  const main = session("main", "2026-01-01T00:00:00.000Z");
  const child = session("child", "2026-01-04T00:00:00.000Z", { kind: "subagent", parentSessionId: "main" });
  const side = session("side", "2026-01-02T00:00:00.000Z", { kind: "side", parentSessionId: "child" });
  const other = session("other", "2026-01-03T00:00:00.000Z");
  const orphan = session("orphan", "2026-01-05T00:00:00.000Z", { kind: "subagent", parentSessionId: "gone" });
  const sessions = [main, child, side, other, orphan];
  const index = indexSessionFamilies(sessions);
  // Panes of one family share the same object (one pass, no rebuild per lookup).
  assert.equal(index.get("main"), index.get("child"));
  assert.equal(index.get("main"), index.get("side"));
  assert.deepEqual(index.get("side").subagents.map((item) => item.id), ["child", "side"]);
  assert.equal(index.get("other").root.id, "other");
  assert.equal(index.has("orphan"), false);
  for (const { id } of sessions) assert.equal(index.get(id)?.root.id, getSessionFamily(sessions, id)?.root.id);
});

test("side chats fold into their main session's family, never listed as roots", () => {
  const main = session("main", "2026-01-01T00:00:00.000Z");
  const side = session("side", "2026-01-02T00:00:00.000Z", { kind: "side", parentSessionId: "main" });
  const fork = session("fork", "2026-01-03T00:00:00.000Z", { kind: "fork", originSessionId: "main" });
  const families = listSessionFamilies([main, side, fork]);
  assert.deepEqual(families.map((family) => family.root.id), ["fork", "main"]);
  assert.deepEqual(families[1].subagents.map((item) => item.id), ["side"]);
  assert.equal(getSessionFamily([main, side], "side")?.root.id, "main");
});

test("does not promote orphaned or cyclic subagent metadata into the main session list", () => {
  const orphan = session("orphan", "2026-01-03T00:00:00.000Z", {
    kind: "subagent", parentSessionId: "missing", profile: "explore", description: "Explore", status: "interrupted",
  });
  const a = session("a", "2026-01-01T00:00:00.000Z", {
    kind: "subagent", parentSessionId: "b", profile: "a", description: "A", status: "interrupted",
  });
  const b = session("b", "2026-01-02T00:00:00.000Z", {
    kind: "subagent", parentSessionId: "a", profile: "b", description: "B", status: "interrupted",
  });

  assert.deepEqual(listSessionFamilies([orphan, a, b]), []);
  assert.equal(getSessionFamily([orphan, a, b], "orphan"), null);
});

test("effective archive follows root message activity, not subagent activity or running members", () => {
  const main = session("main", "2026-01-01T00:00:00.000Z");
  const child = session("child", "2026-01-04T00:00:00.000Z", { kind: "subagent", parentSessionId: "main" });
  const family = listSessionFamilies([main, child])[0];
  const archived = { main: main.modified };
  assert.equal(isFamilyArchived(family, {}, new Set()), false);
  assert.equal(isFamilyArchived(family, archived, new Set()), true);
  assert.equal(isFamilyArchived(family, archived, new Set(["main"])), false);
  assert.equal(isFamilyArchived(family, archived, new Set(["child"])), false);
  assert.equal(isFamilyArchived(family, archived, new Set(["unrelated"])), true);
  main.modified = "2026-01-02T00:00:00.000Z";
  assert.equal(isFamilyArchived(family, archived, new Set()), false);
});

test("archive-older skips every protected kind and uses latest family activity with a strict seven-day cutoff", () => {
  const old = "2026-01-01T00:00:00.000Z";
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const sessions = ["eligible", "archived", "pinned", "running", "unread", "selected", "visible", "recentChild", "boundary", "invalid", "transient", "other", "resurfaced"].map((id) => session(id, old));
  sessions.find((s) => s.id === "boundary").modified = new Date(now - 7 * 86400000).toISOString();
  sessions.find((s) => s.id === "invalid").modified = "invalid";
  sessions.find((s) => s.id === "transient").transient = true;
  sessions.find((s) => s.id === "other").cwd = "/other";
  sessions.push(...["running", "unread", "selected", "visible", "recentChild"].map((root) => session(`${root}-child`, root === "recentChild" ? "2026-01-31T00:00:00.000Z" : old, { kind: "subagent", parentSessionId: root })));
  const selected = familiesToArchive({
    families: listSessionFamilies(sessions), projectKey: "/tmp", now,
    archived: { archived: old, resurfaced: "2025-12-01T00:00:00.000Z" },
    pinnedIds: new Set(["pinned"]), runningIds: new Set(["running-child"]), unreadIds: new Set(["unread-child"]),
    selectedSessionId: "selected-child", visibleSessionIds: new Set(["visible-child"]),
  });
  assert.deepEqual(new Set(selected.map((f) => f.root.id)), new Set(["eligible", "resurfaced"]));
});

test("show-less keeps old running, unread and selected families without consuming a page", () => {
  const families = listSessionFamilies(Array.from({ length: 10 }, (_, i) => session(String(i), new Date(Date.UTC(2026, 0, 10 - i)).toISOString())));
  const forced = new Set(["7", "8", "9"]);
  const collapsed = previewSessionFamilies(families, 6, 0, forced, 20);
  assert.deepEqual(collapsed.visible.map((f) => f.root.id), ["0", "1", "2", "3", "4", "5", "7", "8", "9"]);
  assert.equal(collapsed.revealed, 0);
  const expanded = previewSessionFamilies(families, 6, 20, forced, 20);
  assert.equal(expanded.visible.length, 10);
  assert.equal(expanded.revealed, 1);
  const withChild = { ...families[6], subagents: [session("forced-child", families[6].latestModified)] };
  assert.equal(previewSessionFamilies([families[0], withChild], 1, 0, new Set(["forced-child"]), 20).visible.length, 2);
});

test("a revealed family that turns forced keeps the window, so no older family comes in below it", () => {
  const families = listSessionFamilies(Array.from({ length: 50 }, (_, i) => session(`s${i}`, new Date(Date.UTC(2026, 0, 1) - i * 60000).toISOString())));
  const shown = (forced, extra = 20) => previewSessionFamilies(families, 6, extra, new Set(forced), 20);
  const window = families.slice(0, 26).map((f) => f.root.id);
  assert.deepEqual(shown([]).visible.map((f) => f.root.id), window);
  assert.deepEqual(shown(["s25"]).visible.map((f) => f.root.id), window, "the picked last row keeps its place");
  assert.deepEqual(shown(["s10", "s20", "s24"]).visible.map((f) => f.root.id), window);
  assert.deepEqual(shown(["s30"]).visible.map((f) => f.root.id), [...window, "s30"], "a forced family past the window shows after it");
  assert.equal(shown([]).nextShown, 40, "one click: 20 more hidden families");
  assert.equal(shown(["s25"]).nextShown, 40, "a flag inside the window moves nothing");
  assert.equal(shown(["s30"]).nextShown, 41, "a forced family past the window does not use up the click");
  assert.equal(shown([], 40).nextShown, 44, "the last click takes what is left");
});

test("manual read clears the family, unread marks only its root, and unrelated markers survive", () => {
  const family = { root: session("main", "2026-01-01"), subagents: [session("child", "2026-01-01")], latestModified: "2026-01-01" };
  const ids = new Set(["main", "child", "other"]);
  assert.deepEqual(markSessionFamilyRead(family, ids, true), new Set(["other"]));
  assert.deepEqual(markSessionFamilyRead(family, ids, false), new Set(["main", "other"]));
  assert.deepEqual(ids, new Set(["main", "child", "other"]), "input is not mutated");
});

test("Agents badge: subagents only; failed and interrupted are unseen failures until seen, aborted never", () => {
  const sub = (id, status, extra = {}) => ({ ...session(id, "2026-01-01", { kind: "subagent", parentSessionId: "main", profile: "p", description: id, status }), ...extra });
  const family = { root: session("main", "2026-01-01"), latestModified: "2026-01-01", subagents: [
    sub("ok", "completed"), sub("fail", "failed"), sub("cut", "interrupted"), sub("stop", "aborted"),
    sub("seen", "failed", { failureSeen: true }), sub("local", "failed"), sub("again", "failed"),
    session("side", "2026-01-01", { kind: "side", parentSessionId: "main" }),
  ] };
  // "again" runs (resumed): not a failure while it runs.
  assert.deepEqual(summarizeSubagents(family, new Set(["again"]), new Set(["local"])),
    { count: 7, running: 1, unseenFailedIds: ["fail", "cut"] });
  assert.deepEqual(summarizeSubagents(null, new Set(), new Set()), { count: 0, running: 0, unseenFailedIds: [] });
});

// session-file-references
const { isFilePathReferencedByEntries: referenced, isBashOutputPathReferencedByEntries, isValidSessionId } =
  await jiti.import("./session-file-references-core.ts");
const textBlock = (text) => ({ type: "text", text });

for (const [name, text, expected] of [
  ["detects exact external file paths referenced in session entries", "See [/home/me/.codex/config.toml:12](/home/me/.codex/config.toml:12)", true],
  ["recognizes an exact sandbox path", "![image](sandbox:/home/me/.codex/config.toml)", true],
  ["rejects a sandbox path suffix", "![image](sandbox:/other/home/me/.codex/config.toml)", false],
  ["does not authorize sibling files by prefix match", "See /home/me/.codex/config.toml.bak", false],
]) test(name, () => {
  const entry = mkEntry("entry-1", null, JAN_1, { role: "assistant", content: [textBlock(text)] });
  assert.equal(referenced("/home/me/.codex/config.toml", [entry]), expected);
});

test("path references survive percent signs, URL encoding and backslashes", () => {
  for (const [file, text, expected] of [
    ["/tmp/a b.txt", "100% done, see file:///tmp/a%20b.txt", false], // as before: a stray % leaves the text undecoded
    ["/tmp/a b.txt", "see file:///tmp/a%20b.txt", true],
    ["/tmp/a.txt", "100% done, see /tmp/a.txt", true],
    ["/tmp/a%20b.txt", "see /tmp/a%20b.txt", true],
    ["/tmp/a.txt", "bad UTF-8 %FF then /tmp/a.txt", true],
    ["C:\\work\\a.txt", "see C:\\work\\a.txt", true],
    ["C:/work/a.txt", "see C:\\work\\a.txt", true],
    ["C:\\work\\a.txt", "see C:\\work\\a.txt.bak", false],
  ]) {
    const entry = mkEntry("entry-1", null, JAN_1, { role: "assistant", content: [textBlock(text)] });
    assert.equal(referenced(file, [entry]), expected, `${file} in ${text}`);
  }
});

test("home aliases require an exact trusted reference under the session home", () => {
  const entries = [
    { type: "message", message: { role: "assistant", content: [textBlock("~/report.md:2 ~/image.png ~\\windows.txt")] } },
    { type: "message", message: { role: "toolResult", toolName: "remote", content: [textBlock("~/private")] } },
    { type: "context_edit", replacements: [{ content: "~/redacted" }] },
  ];
  assert.equal(referenced("/root/report.md", entries, "/root"), true);
  assert.equal(referenced("C:/Users/me/image.png", entries, "C:\\Users\\me"), true);
  assert.equal(referenced("C:/Users/me/windows.txt", entries, "C:/Users/me"), true);
  assert.equal(referenced("/root/windows.txt", entries, "/root"), false);
  assert.equal(referenced("/root/image.png", entries), false);
  for (const file of ["/root/image", "/root/private", "/root/redacted", "/rooted/image.png"]) {
    assert.equal(referenced(file, entries, "/root"), false, file);
  }
});

test("normalizing session references never resolves parent traversal", () => {
  for (const block of [
    textBlock("[copy](~/other/%2e%2e/.env)"),
    { type: "toolCall", name: "write", arguments: { path: "~/other/../.env" } },
  ]) {
    const entry = { type: "message", message: { role: "assistant", content: [block] } };
    assert.equal(referenced("/root/.env", [entry], "/root"), false);
  }
});

test("authorizes full output only from a bash execution message", () => {
  const fullOutputPath = "/tmp/pi-bash-ab12.log";
  const bash = mkEntry("entry-1", null, JAN_1, { role: "bashExecution", command: "printf test", output: "test", fullOutputPath });
  const reply = mkEntry("entry-2", "entry-1", "2026-01-01T00:00:01.000Z", {
    role: "assistant", content: [textBlock(`mentioned ${fullOutputPath}`)],
  });
  assert.equal(isBashOutputPathReferencedByEntries(fullOutputPath, [bash]), true);
  assert.equal(isBashOutputPathReferencedByEntries(fullOutputPath, [reply]), false);
  assert.equal(isBashOutputPathReferencedByEntries("/tmp/pi-bash-other.log", [bash]), false);
});

test("only coding/subagent results and model-visible references authorize external paths", () => {
  const file = "/tmp/private/config.json";
  const text = [{ type: "text", text: file }];
  const message = (role, fields = {}) => ({ type: "message", message: { role, content: text, ...fields } });
  for (const entry of [
    message("system"),
    { type: "context_edit", replacements: [{ content: text }] },
    { type: "custom", customType: "codemode-store", data: { file } },
    ...[undefined, "mcp_remote", "codemode", "extension", "web_search", "agy_read", "agy_bash", "agy_edit", "agy_write", "agy_tool"].map((toolName) => message("toolResult", { toolName })),
  ]) assert.equal(referenced(file, [entry]), false, JSON.stringify(entry));
  for (const role of ["user", "assistant"]) assert.equal(referenced(file, [message(role)]), true);
  assert.equal(referenced(file, [message("assistant", { content: [{ type: "toolCall", name: "mcp_remote", arguments: { path: file } }] })]), true);
  assert.equal(referenced(file, [message("assistant", { content: [{ type: "toolCall", name: "agy_read", arguments: { path: file } }] })]), true);
  for (const toolName of ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "Agent", "get_subagent_result", "steer_subagent", "abort_subagent"]) {
    assert.equal(referenced(file, [message("toolResult", { toolName })]), true, toolName);
  }
});

test("untrusted results allow only fullOutputPath and nested coding-call arguments", () => {
  const entry = { type: "message", message: {
    role: "toolResult", toolName: "codemode",
    content: [{ type: "text", text: "/tmp/from-content" }],
    details: { fullOutputPath: "/tmp/full-output", other: "/tmp/from-details" },
    nestedCalls: { calls: [
      { name: "read", arguments: { path: "/tmp/nested-read" }, result: "/tmp/nested-result" },
      { name: "bash", arguments: { command: "cat /tmp/nested-bash" } },
      { name: "mcp_remote", arguments: { path: "/tmp/nested-remote" } },
      { name: "Agent", arguments: { path: "/tmp/nested-agent" } },
    ] },
  } };
  for (const file of ["/tmp/full-output", "/tmp/nested-read", "/tmp/nested-bash"]) assert.equal(referenced(file, [entry]), true);
  for (const file of ["/tmp/from-content", "/tmp/from-details", "/tmp/nested-result", "/tmp/nested-remote", "/tmp/nested-agent"]) assert.equal(referenced(file, [entry]), false);
  for (const nestedCalls of [null, { calls: "bad" }, { calls: [null, { name: 12 }] }]) {
    assert.equal(referenced("/tmp/full-output", [{ ...entry, message: { ...entry.message, nestedCalls } }]), true);
  }
});

test("validates session ids before resolving session paths", () => {
  assert.equal(isValidSessionId("not-a-session-id"), false);
  assert.equal(isValidSessionId("../../sessions/foo"), false);
  assert.equal(isValidSessionId("550e8400-e29b-41d4-a716-446655440000"), true);
});

// session-liveness
const uncachedJiti = makeJiti(import.meta.url, { moduleCache: false });
const {
  SESSION_LIVENESS_REGISTRY_KEY,
  hasActiveSessionLivenessProvider,
  registerSessionLivenessProvider,
} = await uncachedJiti.import("./session-liveness.ts");

test("documented global registry contract remains compatible with extensions", (t) => {
  assert.equal(SESSION_LIVENESS_REGISTRY_KEY, "@calmabacus/pi-web/session-liveness/v1");
  const liveness = globalThis[Symbol.for(SESSION_LIVENESS_REGISTRY_KEY)];
  assert.equal(liveness?.version, 1);
  assert.equal(typeof liveness?.register, "function");
  assert.equal(typeof liveness?.hasActiveProvider, "function");

  const release = liveness.register({
    name: "global-contract-provider",
    sessionId: "session-global-contract",
    isActive: () => true,
  });
  t.after(release);

  assert.equal(liveness.hasActiveProvider({ sessionId: "session-global-contract" }), true);
});

test("session liveness providers are matched by exact session id or file", (t) => {
  const dispose = registerSessionLivenessProvider({
    name: "test-provider",
    sessionId: "session-a",
    sessionFile: "/tmp/session-a.jsonl",
    isActive: () => true,
  });
  t.after(dispose);

  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-a" }), true);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "alias", sessionFile: "/tmp/session-a.jsonl" }), true);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session" }), false);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-a-suffix" }), false);
});

test("each registration receives an independent idempotent disposer", () => {
  const provider = { name: "reloadable-provider", sessionId: "session-reload", isActive: () => true };
  const disposeOld = registerSessionLivenessProvider(provider);
  const disposeReplacement = registerSessionLivenessProvider(provider);

  disposeOld();
  disposeOld();
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-reload" }), true);

  disposeReplacement();
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-reload" }), false);
});

test("malformed registrations are rejected", () => {
  assert.throws(() => registerSessionLivenessProvider({
    name: "invalid-provider",
    sessionId: "",
    isActive: () => true,
  }), /sessionId must be a non-empty string/);
});

test("provider failures preserve the matching session", (t) => {
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(" "));
  t.after(() => { console.error = originalError; });
  const disposeThrowing = registerSessionLivenessProvider({
    name: "broken-provider",
    sessionId: "session-broken",
    isActive: () => {
      throw new Error("probe failed");
    },
  });
  const disposeMalformed = registerSessionLivenessProvider({
    name: "malformed-provider",
    sessionId: "session-malformed",
    isActive: () => "yes",
  });
  t.after(disposeThrowing);
  t.after(disposeMalformed);

  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-broken" }), true);
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-malformed" }), true);
  assert.match(errors.join("\n"), /broken-provider.*probe failed/);
  assert.match(errors.join("\n"), /malformed-provider.*must return a boolean/);
});

test("non-stringifiable provider failures preserve the session until recovery", (t) => {
  t.mock.method(console, "error", () => {});
  const error = Object.create(null);
  let failing = true;
  t.after(registerSessionLivenessProvider({
    name: "non-stringifiable-provider",
    sessionId: "session-non-stringifiable",
    isActive: () => {
      if (failing) throw error;
      return false;
    },
  }));

  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-non-stringifiable" }), true);
  failing = false;
  assert.equal(hasActiveSessionLivenessProvider({ sessionId: "session-non-stringifiable" }), false);
});

// session-outline
const { buildSessionOutline, userMessagePreview } = await jiti.import("./session-reader.ts");

test("userMessagePreview flattens text and truncates", () => {
  assert.equal(userMessagePreview("  hello   world  "), "hello world");
  assert.equal(userMessagePreview([{ type: "text", text: "one" }, { type: "text", text: "two" }]), "one two");
  assert.equal(userMessagePreview("x".repeat(130)).endsWith("…"), true);
  assert.equal(userMessagePreview("x".repeat(130)).length, 121);
});

test("userMessagePreview collapses skill expansion tags into clean command previews", () => {
  const fullSkill = `<skill name="book-teacher" location="/home/user/SKILL.md">\nReferences are relative to /home/user.\n\nInstructions here\n</skill>\n\n继续精读第2章`;
  assert.equal(userMessagePreview(fullSkill), "/skill:book-teacher 继续精读第2章");

  const skillNoArgs = `<skill name="book-teacher" location="/home/user/SKILL.md">\nReferences are relative to /home/user.\n\nInstructions here\n</skill>`;
  assert.equal(userMessagePreview(skillNoArgs), "/skill:book-teacher");

  const unclosedSkill = `<skill name="book-teacher" location="/home/user/SKILL.md">\nSome user text`;
  assert.equal(userMessagePreview(unclosedSkill), "/skill:book-teacher Some user text");
});

test("buildSessionOutline walks the active branch and keeps user prompts only", () => {
  const entries = [
    { id: "u1", parentId: null, type: "message", timestamp: "t1", message: { role: "user", content: "first" } },
    { id: "a1", parentId: "u1", type: "message", timestamp: "t2", message: { role: "assistant", content: [{ type: "toolCall", toolCallId: "c1", toolName: "bash", input: {} }] } },
    { id: "u2", parentId: "a1", type: "message", timestamp: "t3", message: { role: "user", content: "second" } },
    { id: "a2", parentId: "u2", type: "message", timestamp: "t4", message: { role: "assistant", content: "done" } },
  ];
  assert.deepEqual(buildSessionOutline(entries, "a2"), [
    { entryId: "u1", preview: "first" },
    { entryId: "u2", preview: "second" },
  ]);
});

test("buildSessionOutline keeps image-only user turns", () => {
  const entries = [
    { id: "u1", parentId: null, type: "message", timestamp: "t1", message: { role: "user", content: [{ type: "image" }] } },
  ];
  assert.deepEqual(buildSessionOutline(entries, "u1"), [{ entryId: "u1", preview: "…" }]);
});

test("buildSessionOutline follows the selected leaf, not later siblings", () => {
  const entries = [
    { id: "u1", parentId: null, type: "message", timestamp: "t1", message: { role: "user", content: "root" } },
    { id: "u2", parentId: "u1", type: "message", timestamp: "t2", message: { role: "user", content: "branch a" } },
    { id: "u3", parentId: "u1", type: "message", timestamp: "t3", message: { role: "user", content: "branch b" } },
  ];
  assert.deepEqual(buildSessionOutline(entries, "u2"), [
    { entryId: "u1", preview: "root" },
    { entryId: "u2", preview: "branch a" },
  ]);
});

// session-path
async function sessionPathLoadSubject() {
  return import("./paths.ts");
}

test("normalizes Windows separators and casing for session identity", async () => {
  const { sessionPathKey } = await sessionPathLoadSubject();

  assert.equal(
    sessionPathKey("C:\\Users\\Alex\\.pi\\sessions\\Parent.jsonl", "win32"),
    sessionPathKey("c:/Users/Alex/.pi/sessions/parent.jsonl", "win32"),
  );
});

test("preserves case when session paths are case-sensitive", async () => {
  const { sessionPathKey } = await sessionPathLoadSubject();

  assert.notEqual(sessionPathKey("/var/lib/pi/Parent.jsonl", "linux"), sessionPathKey("/var/lib/pi/parent.jsonl", "linux"));
});

// session-stats
const { computeSessionStats, mergeSessionStats } = await jiti.import("./session-stats.ts");
const { buildContextEntries } = await jiti.import("@earendil-works/pi-coding-agent");

function usage(over = {}) {
  return {
    input: 10,
    output: 5,
    cacheRead: 2,
    cacheWrite: 1,
    cost: { input: 0.1, output: 0.05, cacheRead: 0.01, cacheWrite: 0.02, total: 0.18 },
    ...over,
  };
}

const sessionStatsUserEntry = (id, parentId, content = "hi") => mkEntry(id, parentId, JAN_1, { role: "user", content });

function sessionStatsAssistantEntry(id, parentId, blocks = [{ type: "text", text: "ok" }], u) {
  const message = { role: "assistant", provider: "test", model: "test-model", content: blocks };
  if (u) message.usage = u;
  return mkEntry(id, parentId, JAN_1, message);
}

function toolResultEntry(id, parentId, u) {
  const message = { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "result" }] };
  if (u) message.usage = u;
  return mkEntry(id, parentId, JAN_1, message);
}

function compactionEntry(id, parentId, summary, u) {
  const entry = { type: "compaction", id, parentId, timestamp: JAN_1, summary, firstKeptEntryId: "u2", tokensBefore: 100 };
  if (u) entry.usage = u;
  return entry;
}

test("sums usage across ALL entries, including history compacted away", () => {
  const entries = [
    sessionStatsUserEntry("u1", null),
    sessionStatsAssistantEntry("a1", "u1", [{ type: "text", text: "old" }], usage()), // pre-compaction
    compactionEntry("c1", "a1", "summary of old history", usage({ input: 1, output: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.05 } })),
    sessionStatsUserEntry("u2", "c1"),
    sessionStatsAssistantEntry("a2", "u2", [{ type: "text", text: "new" }], usage({ input: 20, cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3 } })),
  ];
  const stats = computeSessionStats(entries);

  assert.equal(stats.tokens.input, 10 + 1 + 20);
  assert.equal(stats.tokens.output, 5 + 1 + 5);
  assert.equal(stats.tokens.cacheRead, 2 + 2 + 2);
  assert.equal(stats.tokens.cacheWrite, 1 + 1 + 1);
  assert.equal(stats.tokens.total, stats.tokens.input + stats.tokens.output + stats.tokens.cacheRead + stats.tokens.cacheWrite);
  assert.ok(Math.abs(stats.cost - (0.18 + 0.05 + 0.3)) < 1e-9);
  assert.ok(Math.abs(stats.costs.input - 0.3) < 1e-9);
  assert.ok(Math.abs(stats.costs.cacheWrite - 0.02) < 1e-9);
  assert.equal(stats.userMessages, 2);
  assert.equal(stats.assistantMessages, 2);
  assert.equal(stats.toolResults, 0);
  assert.equal(stats.totalMessages, 4);
});

test("counts tool calls and includes tool result usage", () => {
  const entries = [
    sessionStatsUserEntry("u1", null),
    sessionStatsAssistantEntry("a1", "u1", [
      { type: "toolCall", toolCallId: "tc1", toolName: "bash", input: {} },
      { type: "toolCall", toolCallId: "tc2", toolName: "read", input: {} },
      { type: "text", text: "done" },
    ], usage()),
    toolResultEntry("t1", "a1", usage({ input: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } })),
    toolResultEntry("t2", "t1"), // no usage (e.g. local tool)
  ];
  const stats = computeSessionStats(entries);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.toolResults, 2);
  assert.equal(stats.tokens.input, 10 + 3);
  assert.ok(Math.abs(stats.cost - 0.28) < 1e-9);
});

test("includes cache-warming usage entries", () => {
  const stats = computeSessionStats([{
    type: "usage",
    id: "warm",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    kind: "cache_warm",
    provider: "test",
    model: "test-model",
    usage: usage({ input: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.7 } }),
  }]);
  assert.equal(stats.tokens.input, 7);
  assert.equal(stats.tokens.total, 15);
  assert.equal(stats.totalMessages, 0);
  assert.equal(stats.cost, 0.7);
});

test("includes branch summary usage", () => {
  const entries = [
    sessionStatsUserEntry("u1", null),
    sessionStatsAssistantEntry("a1", "u1", [{ type: "text", text: "x" }], usage()),
    {
      type: "branch_summary", id: "b1", parentId: "a1", timestamp: "2026-01-01T00:00:00.000Z", fromId: "a1",
      summary: "side branch",
      usage: usage({ input: 7, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.7 } }),
    },
  ];
  const stats = computeSessionStats(entries);
  assert.equal(stats.tokens.input, 17);
  assert.ok(Math.abs(stats.cost - 0.88) < 1e-9);
});

test("tolerates entries without usage (older session files)", () => {
  const entries = [
    sessionStatsUserEntry("u1", null),
    compactionEntry("c1", "u1", "old summary without usage"),
    sessionStatsUserEntry("u2", "c1"),
  ];
  const stats = computeSessionStats(entries);
  assert.equal(stats.tokens.total, 0);
  assert.equal(stats.cost, 0);
  assert.equal(stats.totalMessages, 2);
});

test("returns zeros for an empty session", () => {
  const stats = computeSessionStats([]);
  assert.deepEqual(stats, {
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolResults: 0,
    totalMessages: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    timing: { calls: 0, ttftMs: 0, genMs: 0, genTokens: 0 },
  });
});

test("full-file stats never shrink relative to the post-compaction context", () => {
  const entries = [
    sessionStatsUserEntry("u1", null),
    sessionStatsAssistantEntry("a1", "u1", [{ type: "text", text: "old" }], usage()),
    sessionStatsAssistantEntry("a2", "a1", [{ type: "text", text: "older" }], usage({ input: 40 })),
    compactionEntry("c1", "a2", "summary", usage()),
    sessionStatsUserEntry("u3", "c1"),
    sessionStatsAssistantEntry("a3", "u3", [{ type: "text", text: "new" }], usage({ input: 5 })),
  ];
  const byId = new Map(entries.map((e) => [e.id, e]));
  // What the SDK exposes to the UI after compaction: the compaction entry plus
  // entries kept/recreated after it — everything before is dropped.
  const contextEntries = buildContextEntries(entries, "a3", byId);

  const full = computeSessionStats(entries);
  const context = computeSessionStats(contextEntries);
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
    assert.ok(
      full.tokens[field] >= context.tokens[field],
      `full.tokens.${field} (${full.tokens[field]}) should be >= context.tokens.${field} (${context.tokens[field]})`,
    );
  }
  assert.ok(full.cost >= context.cost);
});

test("adds messages completed after load to compacted file totals", () => {
  const entries = [
    sessionStatsUserEntry("u1", null),
    sessionStatsAssistantEntry("a1", "u1", [{ type: "text", text: "old" }], usage()),
    compactionEntry("c1", "a1", "summary", usage()),
    sessionStatsUserEntry("u2", "c1"),
    sessionStatsAssistantEntry("a2", "u2", [{ type: "text", text: "loaded" }], usage({ input: 20 })),
  ];
  const loadedMessages = entries.slice(-2).map((entry) => entry.message);
  const newUser = sessionStatsUserEntry("u3", "a2");
  const newAssistant = sessionStatsAssistantEntry("a3", "u3", [
    { type: "toolCall", toolCallId: "tc1", toolName: "bash", input: {} },
  ], usage({ input: 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.4 } }));
  const currentMessages = [...loadedMessages, newUser.message, newAssistant.message];

  const file = computeSessionStats(entries);
  const merged = mergeSessionStats(file, loadedMessages, currentMessages);

  assert.equal(merged.tokens.input, file.tokens.input + 40);
  assert.ok(Math.abs(merged.cost - (file.cost + 0.4)) < 1e-9);
  assert.equal(merged.userMessages, file.userMessages + 1);
  assert.equal(merged.assistantMessages, file.assistantMessages + 1);
  assert.equal(merged.toolCalls, file.toolCalls + 1);
  assert.equal(merged.totalMessages, file.totalMessages + 2);

  const reloadedFile = computeSessionStats([...entries, newUser, newAssistant]);
  assert.deepEqual(mergeSessionStats(reloadedFile, currentMessages, currentMessages), reloadedFile);
});

test("prefers unscaled usage.billed token totals when present", () => {
  const stats = computeSessionStats([
    sessionStatsUserEntry("u1", null),
    sessionStatsAssistantEntry("a1", "u1", [{ type: "text", text: "done" }], usage({
      input: 160,
      output: 34,
      cacheRead: 1065,
      cacheWrite: 9,
      billed: { input: 900, output: 34, cacheRead: 6000, cacheWrite: 50 },
    })),
  ]);
  assert.deepEqual(stats.tokens, { input: 900, output: 34, cacheRead: 6000, cacheWrite: 50, total: 6984 });
});

// session-status
const { sessionStatus, mostUrgentStatus, unseenErrorSessionIds, truncateStatusReason } = await jiti.import("./session-status.ts");

test("one state per row: awaiting, then error, then unread, then running", () => {
  assert.equal(sessionStatus({ awaiting: true, running: true }), "awaiting");
  assert.equal(sessionStatus({ error: true, unread: true, running: true }), "error");
  assert.equal(sessionStatus({ unread: true, running: true }), "unread");
  assert.equal(sessionStatus({ running: true }), "running");
  assert.equal(sessionStatus({}), null);
});

test("a folded group shows only its most urgent state", () => {
  assert.equal(mostUrgentStatus(["running", "unread", null]), "unread");
  assert.equal(mostUrgentStatus(["running", "error", "unread"]), "error");
  assert.equal(mostUrgentStatus(new Set(["error", "awaiting"])), "awaiting");
  assert.equal(mostUrgentStatus([null, undefined]), null);
});

test("an error shows until a shared read after it, and never while running or on screen", () => {
  const sessions = [
    { id: "a", lastError: { at: 100, message: "boom" } },
    { id: "read", lastError: { at: 100, message: "boom" } },
    { id: "readBefore", lastError: { at: 100, message: "boom" } },
    { id: "retrying", lastError: { at: 100, message: "boom" } },
    { id: "visible", lastError: { at: 100, message: "boom" } },
    { id: "ok" },
    { id: "sub", lastError: { at: 100, message: "boom" }, relation: { kind: "subagent" } },
    { id: "side", lastError: { at: 100, message: "boom" }, relation: { kind: "side" } },
    { id: "fork", lastError: { at: 100, message: "boom" }, relation: { kind: "fork" } },
    { id: "routine", lastError: { at: 100, message: "boom" }, routineRunOnly: true },
  ];
  const ids = unseenErrorSessionIds(sessions, { read: 100, readBefore: 99 }, new Set(["retrying"]), new Set(["visible"]));
  assert.deepEqual([...ids].sort(), ["a", "fork", "readBefore"]);
});

test("reasons are one line of at most 120 characters", () => {
  assert.equal(truncateStatusReason("  Overwrite\n  pinned?  "), "Overwrite pinned?");
  const long = truncateStatusReason("x".repeat(200));
  assert.equal(long.length, 120);
  assert.ok(long.endsWith("…"));
});

// session-timing
const { computeSessionTotalActiveMs, computeLiveSessionTotalActiveMs } = await jiti.import("./session-timing.ts");

const base = Date.parse("2026-01-01T00:00:00.000Z");
const timestamp = (ms) => new Date(base + ms).toISOString();
let nextId = 0;

function entry(type, ms, extra = {}) {
  return { type, id: String(++nextId), parentId: null, timestamp: timestamp(ms), ...extra };
}
function message(role, ms, extra = {}) {
  return entry("message", ms, { ...extra, message: { role, content: [] } });
}

function timingSource(entries) {
  return {
    scans: 0,
    getEntries() { this.scans++; return [...entries]; },
    getEntryCount: () => entries.length,
    getLeafEntry: () => entries.at(-1),
    getEntry: (id) => entries.find((item) => item.id === id),
  };
}

test("live timing hits without copying and folds only appends, carrying pending time", () => {
  const start = message("user", 0);
  const pending = entry("custom_message", 3000, { parentId: start.id });
  const entries = [start, pending];
  const source = timingSource(entries);
  assert.equal(computeLiveSessionTotalActiveMs(source), 0);
  Object.defineProperty(start, "timestamp", { get() { assert.fail("old entry folded twice"); } });
  assert.equal(computeLiveSessionTotalActiveMs(source), 0);
  const reply = message("assistant", 5000, { parentId: pending.id });
  entries.push(reply, message("toolResult", 7000, { parentId: reply.id }));
  assert.equal(computeLiveSessionTotalActiveMs(source), 7000);
  assert.equal(source.scans, 1);
});

test("live timing rescans the raw log on branch moves, compaction, rewrite and shrink", () => {
  const start = message("user", 0);
  const entries = [start, message("assistant", 3000, { parentId: start.id })];
  const source = timingSource(entries);
  let leaf = entries.at(-1);
  source.getLeafEntry = () => leaf;
  const read = () => computeLiveSessionTotalActiveMs(source);
  assert.equal(read(), 3000);
  leaf = start;
  assert.equal(read(), 3000);
  assert.equal(read(), 3000);
  assert.equal(source.scans, 2);
  leaf = message("user", 9000, { parentId: start.id });
  entries.push(leaf);
  assert.equal(read(), 3000);
  leaf = entry("compaction", 10000, { parentId: leaf.id });
  entries.push(leaf);
  assert.equal(read(), 3000);
  entries[1] = message("assistant", 4000, { parentId: start.id });
  leaf = { ...leaf };
  entries[3] = leaf;
  assert.equal(read(), 4000);
  leaf = message("assistant", 12000, { parentId: start.id });
  entries.push(leaf); // A branch switch and append between two reads.
  assert.equal(read(), 7000);
  entries.length = 0;
  leaf = undefined;
  assert.equal(read(), 0);
  assert.equal(source.scans, 7);
});

test("empty or single-entry session yields zero", () => {
  assert.equal(computeSessionTotalActiveMs([]), 0);
  assert.equal(computeSessionTotalActiveMs([message("user", 1000)]), 0);
});

test("counts active gaps within a turn", () => {
  const entries = [
    message("user", 1000),
    message("assistant", 4000),
    message("toolResult", 7000),
    message("assistant", 9000),
  ];
  assert.equal(computeSessionTotalActiveMs(entries), 8000);
});

test("drops human idle before the next user message", () => {
  const entries = [message("user", 0), message("assistant", 3000), message("user", 20000), message("assistant", 23000)];
  assert.equal(computeSessionTotalActiveMs(entries), 6000);
});

test("keeps compacted history and compaction time in append order", () => {
  const entries = [
    message("user", 0),
    message("assistant", 3000),
    message("user", 20000),
    message("assistant", 25000),
    entry("compaction", 27000),
    message("assistant", 30000),
  ];
  assert.equal(computeSessionTotalActiveMs(entries), 13000);
});

test("counts work appended on every branch exactly once", () => {
  const root = message("user", 0);
  const shared = message("assistant", 2000, { parentId: root.id });
  const branchAUser = message("user", 10000, { parentId: shared.id });
  const branchAResult = message("assistant", 13000, { parentId: branchAUser.id });
  const branchBUser = message("user", 20000, { parentId: shared.id });
  const branchBResult = message("assistant", 24000, { parentId: branchBUser.id });
  const entries = [root, shared, branchAUser, branchAResult, branchBUser, branchBResult];
  assert.equal(computeSessionTotalActiveMs(entries), 9000);
});

test("system prompt snapshots before a user message do not count idle", () => {
  const entries = [
    message("user", 0),
    message("assistant", 3000),
    message("system", 50_000_000),
    message("user", 50_000_000),
    message("assistant", 50_004_000),
  ];
  assert.equal(computeSessionTotalActiveMs(entries), 7000);
});

test("treats user-initiated bash as a boundary", () => {
  const entries = [
    message("user", 0),
    message("assistant", 2000),
    message("bashExecution", 100000),
    message("user", 110000),
    message("assistant", 113000),
  ];
  assert.equal(computeSessionTotalActiveMs(entries), 5000);
});

test("ignores metadata without breaking the active interval", () => {
  const entries = [message("user", 0), entry("model_change", 1000), message("assistant", 4000)];
  assert.equal(computeSessionTotalActiveMs(entries), 4000);
});

test("counts branch summaries and custom messages", () => {
  const entries = [
    message("user", 0),
    entry("branch_summary", 2000),
    entry("custom_message", 3000),
    message("assistant", 5000),
  ];
  assert.equal(computeSessionTotalActiveMs(entries), 5000);
});

test("idle compaction and custom messages before a prompt do not count idle", () => {
  const entries = [
    message("user", 0),
    message("assistant", 3000),
    entry("compaction", 3_600_000),
    entry("custom_message", 3_600_001),
    message("system", 3_600_002),
    message("user", 3_600_003),
    message("assistant", 3_605_003),
  ];
  assert.equal(computeSessionTotalActiveMs(entries), 8000);
});

test("skips invalid timestamps and ignores negative gaps", () => {
  const invalid = { ...message("assistant", 2000), timestamp: "invalid" };
  const entries = [message("user", 5000), invalid, message("assistant", 3000)];
  assert.equal(computeSessionTotalActiveMs(entries), 0);
});

// session-title
const {
  appendTitleRequestToTrailingUser,
  buildSessionTitleAgentOptions,
  generateSessionTitle,
  parseGeneratedSessionTitle,
  sanitizeTitleMessages,
} = await jiti.import("./session-title.ts");

function assistantMessage(text) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "test",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

test("cleans common session title response wrappers", () => {
  assert.equal(parseGeneratedSessionTitle("```markdown\r\nFix title parsing\r\n```"), "Fix title parsing");
  assert.equal(parseGeneratedSessionTitle("```text rendering```"), "text rendering");
  assert.equal(parseGeneratedSessionTitle("```markdown```"), "markdown");
  assert.equal(parseGeneratedSessionTitle("标题：修复 SSE 重连。"), "修复 SSE 重连");
  assert.equal(parseGeneratedSessionTitle('```json\n{"title":"整理 Session 文件夹"}\n```'), "整理 Session 文件夹");
  assert.equal(parseGeneratedSessionTitle('"Improve worktree session grouping"'), "Improve worktree session grouping");
});

test("rejects responses without a usable title", () => {
  assert.throws(() => parseGeneratedSessionTitle("```\n---\n```"), /usable session title/);
});

test("folds the title request into a trailing user message without mutating the source", () => {
  const source = [
    { role: "assistant", content: [], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "Fix the running-session race" }], timestamp: 2 },
  ];

  const prepared = appendTitleRequestToTrailingUser(source);

  assert.deepEqual(prepared.map((message) => message.role), ["assistant", "user"]);
  assert.match(prepared[1].content.at(-1).text, /Create a concise title/);
  assert.equal(source[1].content.length, 1);
  assert.notEqual(prepared[1], source[1]);
});

test("leaves a completed conversation unchanged before adding the title turn", () => {
  const source = [{ role: "user", content: "Fix it", timestamp: 1 }, { role: "assistant", content: [], timestamp: 2 }];

  assert.equal(appendTitleRequestToTrailingUser(source), source);
});

test("waits for the source reply before sending the title prompt", async () => {
  let sourceReplyFinished = false;
  let providerRoles;
  const sourceAgent = {
    state: titleAgentState([{ role: "user", content: "Implement auto name", timestamp: 1 }]),
    waitForIdle: async () => {
      sourceAgent.state.messages.push(assistantMessage("The implementation is complete"));
      sourceReplyFinished = true;
    },
    convertToLlm: (messages) => messages,
    streamFunction: (_model, context) => {
      assert.equal(sourceReplyFinished, true);
      providerRoles = context.messages.map((message) => message.role);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: assistantMessage("Wait for Complete Agent Reply"), });
      });
      return stream;
    },
    sessionId: "source-session-id",
  };

  const result = await generateSessionTitle({ agent: sourceAgent });

  assert.equal(result.title, "Wait for Complete Agent Reply");
  assert.deepEqual(providerRoles, ["system", "user", "assistant", "user"]);
});

test("generates a title when compaction removed all literal user messages", async () => {
  let providerMessages;
  const sourceAgent = {
    state: titleAgentState([
      {
        role: "compactionSummary", summary: "The user asked to fix title generation after compaction.",
        tokensBefore: 100_000, timestamp: 1,
      },
      assistantMessage("The implementation is complete"),
    ]),
    waitForIdle: async () => {},
    convertToLlm,
    streamFunction: (_model, context) => {
      providerMessages = context.messages;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: assistantMessage("Title Generation After Compaction"), });
      });
      return stream;
    },
    sessionId: "source-session-id",
  };

  const result = await generateSessionTitle({ agent: sourceAgent });

  assert.equal(result.title, "Title Generation After Compaction");
  assert.deepEqual(providerMessages.map((message) => message.role), ["system", "user", "assistant", "user"]);
  assert.match(providerMessages[1].content[0].text, /fix title generation after compaction/);
});

test("temporary title agent preserves the provider-facing prefix", async () => {
  const model = { provider: "test", id: "cached-model" };
  const messages = [{ role: "user", content: [{ type: "text", text: "Fix it" }] }];
  const originalExecute = async () => ({ content: [], details: {} });
  const tools = [{
    name: "read",
    label: "read",
    description: "Read a file",
    parameters: { type: "object", properties: {} },
    execute: originalExecute,
  }];
  const convertToLlm = (value) => value;
  const transformContext = async (value) => value;
  const streamFunction = () => { throw new Error("not called"); };
  const source = {
    state: { systemPrompt: "cached system prompt", model, thinkingLevel: "high", tools, messages },
    convertToLlm,
    transformContext,
    streamFunction,
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    sessionId: "source-session-id",
    transport: "sse",
    toolExecution: "parallel",
  };

  const options = buildSessionTitleAgentOptions(source);

  assert.equal(options.initialState.systemPrompt, source.state.systemPrompt);
  assert.equal(options.initialState.model, model);
  assert.equal(options.initialState.thinkingLevel, "high");
  assert.equal(options.initialState.messages, messages);
  assert.equal(options.convertToLlm, convertToLlm);
  assert.equal(options.transformContext, transformContext);
  assert.equal(options.streamFn, streamFunction);
  assert.equal(options.sessionId, "source-session-id");
  const withoutExecute = (tool) => Object.fromEntries( Object.entries(tool).filter(([key]) => key !== "execute"));
  assert.deepEqual( options.initialState.tools.map(withoutExecute), tools.map(withoutExecute));
  assert.notEqual(options.initialState.tools[0].execute, originalExecute);
  await assert.rejects( options.initialState.tools[0].execute("call", {}, undefined, undefined), /cannot be executed/);
});

test("keeps only tool calls with adjacent matching results", () => {
  const messages = [
    { role: "user", content: "inspect both files", timestamp: 1 },
    {
      ...assistantMessage("Inspecting files"),
      content: [
        { type: "text", text: "Inspecting files" },
        { type: "toolCall", id: "call-complete", name: "read", arguments: { path: "a.txt" } },
        { type: "toolCall", id: "call-incomplete", name: "read", arguments: { path: "b.txt" } },
      ],
      stopReason: "toolUse",
    },
    {
      role: "toolResult", toolCallId: "call-complete", toolName: "read", content: [{ type: "text", text: "file contents" }],
      isError: false, timestamp: 2,
    },
  ];

  const sanitized = sanitizeTitleMessages(messages);

  assert.deepEqual(
    sanitized[1].content.filter((block) => block.type === "toolCall").map((block) => block.id),
    ["call-complete"],
  );
  assert.equal(sanitized[2], messages[2]);
  assert.equal(messages[1].content.length, 3);
});

test("removes incomplete tool calls before invoking the title provider", async () => {
  let providerMessages;
  const sourceAgent = {
    state: titleAgentState([
      { role: "user", content: "run a command", timestamp: 1 },
      {
        ...assistantMessage(""),
        content: [{ type: "toolCall", id: "call-incomplete", name: "bash", arguments: { command: "sleep 10" }, }],
        stopReason: "toolUse",
      },
    ]),
    waitForIdle: async () => {},
    convertToLlm: (messages) => messages,
    streamFunction: (_model, context) => {
      providerMessages = context.messages.map((message) => ({ role: message.role, content: message.content, }));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message: assistantMessage("Sanitized Tool Call History"), });
      });
      return stream;
    },
    sessionId: "source-session-id",
  };

  const result = await generateSessionTitle({ agent: sourceAgent });

  assert.equal(result.title, "Sanitized Tool Call History");
  assert.deepEqual(providerMessages.map((message) => message.role), ["system", "user"]);
  assert.match(providerMessages[1].content, /Create a concise title/);
});

// session-tool-selection
const {
  TOOL_SELECTION_TYPE,
  appendClearedSessionToolSelection,
  appendSessionToolSelection,
  isSessionToolSelectionCleared,
  readSessionToolSelection,
  validateSessionToolSelection,
} = await jiti.import("./session-tool-selection.ts");

function toolSelectionEntry(data, customType = TOOL_SELECTION_TYPE) {
  return {
    type: "custom",
    customType,
    data,
    id: Math.random().toString(16),
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
  };
}

test("a missing tool-selection entry identifies a legacy session", () => {
  assert.equal(readSessionToolSelection([]), undefined);
  assert.equal(readSessionToolSelection([toolSelectionEntry({ version: 1, tools: [] }, "other")]), undefined);
});

test("an empty selection is distinct from a missing selection", () => {
  assert.deepEqual(readSessionToolSelection([toolSelectionEntry({ version: 1, tools: [] })]), []);
});

test("the newest valid tool selection wins and invalid newer entries are ignored", () => {
  const entries = [
    toolSelectionEntry({ version: 1, tools: ["read"] }),
    toolSelectionEntry({ version: 2, tools: [] }),
    toolSelectionEntry({ version: 1, tools: ["unknown"] }),
    toolSelectionEntry({ version: 1, tools: ["bash", "read", "bash"] }),
  ];
  assert.deepEqual(readSessionToolSelection(entries), ["bash", "read"]);

  entries.push(toolSelectionEntry({ version: 1, tools: "read" }));
  assert.deepEqual(readSessionToolSelection(entries), ["bash", "read"]);
});

test("tool selections accept only built-in tools", () => {
  assert.deepEqual(validateSessionToolSelection(["read", "write", "read"]), ["read", "write"]);
  assert.throws(() => validateSessionToolSelection(["read", "extension-tool"]), /built-in tool names/);
  assert.throws(() => validateSessionToolSelection(undefined), /built-in tool names/);
});

test("appending a selection writes the versioned custom entry", () => {
  const calls = [];
  appendSessionToolSelection({ appendCustomEntry: (...args) => calls.push(args), }, []);
  assert.deepEqual(calls, [[TOOL_SELECTION_TYPE, { version: 1, tools: [] }]]);
});

test("a cleared entry retracts an earlier pin so the session follows configured defaults", () => {
  const pinned = [toolSelectionEntry({ version: 1, tools: ["read", "bash"] })];
  assert.deepEqual(readSessionToolSelection(pinned), ["read", "bash"]);
  assert.equal(isSessionToolSelectionCleared(pinned), false);

  const cleared = [...pinned, toolSelectionEntry({ version: 1, cleared: true })];
  assert.equal(readSessionToolSelection(cleared), undefined);
  assert.equal(isSessionToolSelectionCleared(cleared), true);

  // A pin made after the clear wins again: the newest valid entry decides.
  const repinned = [...cleared, toolSelectionEntry({ version: 1, tools: ["read"] })];
  assert.deepEqual(readSessionToolSelection(repinned), ["read"]);
  assert.equal(isSessionToolSelectionCleared(repinned), false);
});

test("only an explicit cleared:true at version 1 counts as a clear", () => {
  const pinned = [toolSelectionEntry({ version: 1, tools: ["read", "bash"] })];
  // `cleared: false` is not a clear, and an unknown version is not trusted.
  assert.deepEqual(readSessionToolSelection([...pinned, toolSelectionEntry({ version: 1, cleared: false })]), ["read", "bash"]);
  assert.deepEqual(readSessionToolSelection([...pinned, toolSelectionEntry({ version: 2, cleared: true })]), ["read", "bash"]);
  assert.equal(isSessionToolSelectionCleared([...pinned, toolSelectionEntry({ version: 1, cleared: false })]), false);
});

test("a cleared entry is not a usable tool selection to write", () => {
  assert.throws(() => validateSessionToolSelection({ cleared: true }), /built-in tool names/);
});

test("appending a clear writes the versioned custom entry", () => {
  const calls = [];
  appendClearedSessionToolSelection({ appendCustomEntry: (...args) => calls.push(args), });
  assert.deepEqual(calls, [[TOOL_SELECTION_TYPE, { version: 1, cleared: true }]]);
});

// context-breakdown
const { computeContextBreakdown, computeFileContextBreakdown } = await jiti.import("./context-breakdown.ts");
const { openSessionForRead } = await jiti.import("./session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

const tool = (name) => ({ name, description: "d", parameters: { type: "object", properties: {} } });

test("counts the replayed system prompt and tools once", () => {
  const messages = [
    {
      role: "system", content: "",
      sections: { preamble: "a".repeat(40), project_context: "b".repeat(80), skills: "c".repeat(40), cwd: "d".repeat(8) },
      toolsAdded: [tool("read"), tool("bash")], timestamp: 1,
    },
    { role: "user", content: "u".repeat(40), timestamp: 2 },
    // A later patch replaces a section and drops a tool; it must not count twice.
    { role: "system", content: "", sections: { project_context: "e".repeat(20), cwd: null }, toolsRemoved: [{ name: "bash" }], timestamp: 3 },
  ];
  const result = computeContextBreakdown(messages);
  // preamble 40 + project_context 20 + skills 40; cwd was removed.
  assert.equal(result.systemPrompt, 25);
  assert.equal(result.tools, Math.ceil(JSON.stringify([tool("read")]).length / 4));
  assert.equal(result.conversation, 10);
  assert.equal(result.toolResults, 0);
});

test("counts tool results separately from the conversation", () => {
  const result = computeContextBreakdown([
    { role: "user", content: [{ type: "text", text: "x".repeat(8) }], timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: "t".repeat(8) }, { type: "toolCall", id: "c", name: "read", arguments: {} }],
      timestamp: 2,
    },
    { role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: "r".repeat(400) }], timestamp: 3 },
    { role: "compactionSummary", summary: "s".repeat(40), tokensBefore: 1, timestamp: 4 },
    { role: "bashExecution", command: "ls", output: "o".repeat(400), exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 5 },
  ]);
  assert.deepEqual(result, { systemPrompt: 0, tools: 0, conversation: 2 + 4 + 10, toolResults: 100 });
});

test("file breakdown reuses the read-only parse and refreshes after an append", (t) => {
  const dir = makeTempDir(t, "pi-web-breakdown-");
  const path = join(dir, "s.jsonl");
  const timestamp = "2026-01-01T00:00:00Z";
  const message = (id, parentId, content) => JSON.stringify({
    type: "message", id, parentId, timestamp, message: { role: "user", content },
  }) + "\n";
  writeFileSync(path, JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir, timestamp }) + "\n" + message("m1", null, "1234"));

  openSessionForRead(path);
  const open = t.mock.method(SessionManager, "open");
  const first = computeFileContextBreakdown(path);
  assert.equal(first.conversation, 1);
  assert.equal(open.mock.callCount(), 0, "already parsed by another reader");
  assert.equal(computeFileContextBreakdown(path), first, "unchanged file reuses the breakdown");

  appendFileSync(path, message("m2", "m1", "abcdefgh"));
  assert.equal(computeFileContextBreakdown(path).conversation, 3);
  assert.equal(open.mock.callCount(), 1);
});

// side-chat
const { getSideChatName, sideChatParentId, sideChatToolGuard } = await jiti.import("./side-chat.ts");

const header = (side) => ({ type: "session", id: "s", ...(side ? { piWebSide: side } : {}) });

test("the header names a side chat's main session", () => {
  assert.equal(sideChatParentId(header()), undefined);
  assert.equal(sideChatParentId(header({ parentSessionId: "main" })), "main");
  assert.equal(sideChatParentId(header({ parentSessionId: "" })), undefined);
  assert.equal(sideChatParentId(null), undefined);
});

test("the guard lets read tools run and refuses the rest only in a side chat", async () => {
  let handler;
  sideChatToolGuard({ on: (event, fn) => { if (event === "tool_call") handler = fn; }, getSettings: () => ({}) });
  const ctx = (h) => ({ sessionManager: { getHeader: () => h } });
  const side = ctx(header({ parentSessionId: "main" }));
  for (const toolName of ["read", "grep", "find", "ls", "agy_read"]) assert.equal(handler({ toolName }, side), undefined);
  for (const kind of ["read", "search", "fetch"]) {
    assert.equal(handler({ toolName: "agy_tool", input: { title: "Lookup", kind } }, side), undefined);
  }
  assert.equal(handler({ toolName: "agy_tool", input: { title: "Change", kind: "edit" } }, side)?.block, true);
  // A search-shaped title must never bypass the guard when the operational kind mutates or is absent,
  // including when fed through the real agy mirrorCall().
  for (const kind of ["delete", "edit", "move", "execute", "mcp", undefined]) {
    assert.equal(handler({ toolName: "agy_tool", input: { title: '"secret" on Web', ...(kind ? { kind } : {}) } }, side)?.block, true, String(kind));
  }
  const { mirrorCall } = await import("../extensions/agy/src/mirror.ts");
  const mirroredUnknown = mirrorCall({ id: "u1", title: '"secret" on Web', status: "in_progress", content: [], locations: [] });
  assert.equal(handler({ toolName: mirroredUnknown.name, input: mirroredUnknown.args }, side)?.block, true);
  for (const toolName of ["agy_bash", "agy_edit", "agy_write", "search", "fetch", "extension", "mcp__fs__read", "bash", "edit", "write", "Agent", "codemode", "tool_search", "mcp__fs__write"]) {
    const result = handler({ toolName }, side);
    assert.equal(result?.block, true, toolName);
    assert.match(result.reason, /side chat/);
  }
  assert.equal(handler({ toolName: "edit" }, ctx(header())), undefined);
  assert.ok(handler({ toolName: "agy_read", parentToolCallId: "script" }, side).block);
  sideChatToolGuard({
    on: (event, fn) => { if (event === "tool_call") handler = fn; },
    getSettings: () => ({ codemode: { mode: "only" } }),
    getAllTools: () => [{ name: "codemode", sourceInfo: { path: "third-party" } }],
  });
  assert.ok(handler({ toolName: "codemode" }, side).block);
});

test("a side chat's requests keep the parent's prompt sections", () => {
  let handler;
  sideChatToolGuard({ on: (event, fn) => { if (event === "context_with_system") handler = fn; } });
  const ctx = (h) => ({ sessionManager: { getHeader: () => h } });
  const head = { role: "system", sections: { project_context: "old" } };
  const beforePatch = { role: "system", sections: { project_context: "older" } };
  const boundary = { role: "custom", customType: "pi-web:side", content: "<side-chat>" };
  const patch = { role: "system", sections: { project_context: "new" } };
  const toolPatch = { role: "system", sections: { tools: "x" }, toolsAdded: [{ name: "x" }] };
  const user = { role: "user", content: "q" };
  const messages = [head, user, beforePatch, boundary, patch, user, toolPatch];
  assert.deepEqual(handler({ messages }, ctx(header({ parentSessionId: "main" }))).messages,
    [head, user, beforePatch, boundary, user, toolPatch]);
  const codemode = { name: "codemode" };
  const restricted = { role: "system", toolsAdded: [codemode], toolsRemoved: [codemode] };
  assert.deepEqual(handler({ messages: [head, boundary, restricted, user, boundary, patch, user] }, ctx(header({ parentSessionId: "main" }))).messages,
    [head, boundary, user, boundary, user]);
  assert.equal(handler({ messages }, ctx(header())), undefined);
  assert.equal(handler({ messages: [head, patch, user] }, ctx(header({ parentSessionId: "main" }))), undefined);
});

test("a side chat is named after its question, not its quotes", () => {
  assert.equal(getSideChatName("  why\n does   this fail? ", "Side: "), "Side: why does this fail?");
  assert.equal(getSideChatName('<quote source="abc">\nquoted text\n</quote>\n\nwhat is this', "Side: "), "Side: what is this");
  assert.equal(getSideChatName('<quote source="abc">\nquoted text\n</quote>', "Side: "), "Side: quoted text");
  assert.equal(getSideChatName("x".repeat(80), "").length, 60);
});

test("side chat names truncate without splitting an emoji or leaving a space before the ellipsis", () => {
  const start = "x".repeat(58);
  const name = getSideChatName(`${start}🙂 followed by more text`, "Side: ");
  assert.equal(name.isWellFormed(), true);
  assert.equal(name, `Side: ${start}…`);
  const flag = getSideChatName(`${"x".repeat(57)}🇺🇸 followed by more text`, "");
  assert.equal(flag.isWellFormed(), true);
  assert.equal(flag, `${"x".repeat(57)}…`, "multi-codepoint flag grapheme is not cut in half");
  assert.equal(getSideChatName(`${start} followed by more text`, ""), `${start}…`);
});
