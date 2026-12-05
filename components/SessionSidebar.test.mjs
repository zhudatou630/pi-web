import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import ts from "typescript";
import vm, { Script } from "node:vm";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { setImmediate as _setImmediatePromise } from "node:timers/promises";

const sharedJiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await sharedJiti.import("react");
const { renderToStaticMarkup } = await sharedJiti.import("react-dom/server");
const { I18nProvider } = await sharedJiti.import("@/hooks/useI18n");
const { getSessionListIndices, SessionItem, SessionActivitySummary } = await sharedJiti.import("./SessionSidebar.tsx");

// === SessionSidebar.test.mjs ===
{
const jiti = sharedJiti;
const { parseUnreadMarks, sameUnreadMarks, withoutReadMarks, hasRecentAttention } = await jiti.import("../lib/unread-state.ts");

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
test("a folded group shows only its most urgent state as one dot, without counts", async () => {
  const React = await jiti.import("react");
  const { renderToStaticMarkup } = await jiti.import("react-dom/server");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const render = (activity, props = {}) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SessionActivitySummary, { activity, ...props })));
  const base = { awaiting: 0, running: 0, unread: 0, error: 0, keepalive: 0 };
  const dots = (html) => [...html.matchAll(/data-status="(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(dots(render({ ...base, awaiting: 2, running: 1, unread: 3, error: 1 })), ["awaiting"]);
  assert.deepEqual(dots(render({ ...base, running: 1, unread: 3, error: 1 })), ["error"]);
  assert.deepEqual(dots(render({ ...base, running: 4, unread: 3 })), ["unread"]);
  assert.deepEqual(dots(render({ ...base, running: 4 })), ["running"]);
  const mixed = render({ ...base, awaiting: 2, running: 1, unread: 3 });
  assert.match(mixed, /aria-label="Awaiting input"/);
  assert.doesNotMatch(mixed, />[0-9]+</, "no counts");
  // An expanded group already shows its rows' dots; standing glyphs (keepalive, routines) stay.
  const expanded = render({ ...base, running: 1, keepalive: 2 }, { showStatus: false });
  assert.deepEqual(dots(expanded), []);
  assert.match(expanded, /aria-label="Keeping prompt cache warm"/);
  assert.match(source, /!pinnedOpen && <SessionActivitySummary activity=\{pinnedActivity\}/);
  assert.match(source, /<SessionActivitySummary activity=\{activity\} showStatus=\{!singleProject && !expanded\} \/>/);
});

test("unread storage updates replace dated markers without echoing writes", () => {
  const start = source.indexOf("  useEffect(() => {\n    if (sameUnreadMarks(storedUnreadMarksRef");
  const end = source.indexOf("  useEffect(() => {\n    let expiry", start);
  const localStorage = {};
  const listeners = new Map();
  const writes = [];
  const effects = [];
  let marks = new Map([["stale", 1], ["keep", 2]]);
  const storedUnreadMarksRef = { current: marks };
  const context = vm.createContext({
    Map, parseUnreadMarks, sameUnreadMarks, storedUnreadMarksRef,
    window: { localStorage, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: (name) => listeners.delete(name) },
    UNREAD_SESSIONS_STORAGE_KEY: "unread", unreadMarks: marks,
    setUnreadMarks: (update) => { marks = update(marks); },
    saveUnreadMarks: (value) => writes.push([...value]), useEffect: (fn) => effects.push(fn),
  });
  vm.runInContext(ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText, context);
  const [persist, subscribe] = effects;
  const cleanup = subscribe();
  const receive = (key, newValue, storageArea = localStorage) => listeners.get("storage")({ key, newValue, storageArea });
  const flush = () => { context.unreadMarks = marks; persist(); };
  receive("other", '["ignored"]'); receive("unread", '["ignored"]', {});
  assert.equal(marks.size, 2);
  receive("unread", '{"keep":2,"new":3}'); flush();
  assert.deepEqual([...marks], [["keep", 2], ["new", 3]]);
  assert.equal(writes.length, 0);
  const unchanged = marks;
  receive("unread", '{"new":3,"keep":2}'); assert.equal(marks, unchanged);
  marks = new Map([...marks, ["local", 4]]); flush();
  assert.equal(writes.length, 1);
  for (const value of [null, "{broken", "{}", "[]"]) { receive("unread", value); flush(); assert.equal(marks.size, 0); }
  assert.equal(writes.length, 1);
  cleanup(); assert.equal(listeners.size, 0);
});

test("background completion waits across waves, respects Stop, and treats either pane as read", () => {
  const start = source.indexOf("  useEffect(() => {\n    const previous = previousRunningSessionIdsRef.current;");
  const code = source.slice(start, source.indexOf("  useEffect(() => {\n    fetch(\"/api/home\")", start));
  for (const [visibleSessionKey, attended] of ["", "primary\nparent", "parent\nsecondary"].flatMap((key) => [true, false].map((attended) => [key, attended]))) {
    let unread = new Map();
    const notices = [];
    const context = vm.createContext({
      Set, Map, hasRecentAttention, sameUnreadMarks, withoutReadMarks,
      lastInputAtRef: { current: 1 }, performance: { now: () => 10 }, document: { visibilityState: "visible", hasFocus: () => attended },
      readSnapshotRef: { current: { serverNow: 10, readAt: {}, completedAt: { parent: 10 } } },
      visibleSessionKey, runningSessionIds: new Set(), subagentsActiveSessionIds: new Set(),
      previousRunningSessionIdsRef: { current: new Set() },
      runningObservedAtRef: { current: 0 }, previousRunningObservedAtRef: { current: 0 },
      currentSuppressedCompletionSessionIdsRef: { current: new Set() },
      previousSuppressedCompletionSessionIdsRef: { current: new Set() },
      allSessions: [{ id: "parent" }, { id: "child", relation: { kind: "subagent" } }],
      familyParentId: (session) => session.relation?.kind === "subagent" ? "parent" : undefined,
      setUnreadMarks: (update) => { unread = update(unread); },
      loadSessions() {}, onBackgroundTaskDone: (ids) => notices.push([...ids]),
      useEffect: (effect) => effect(),
    });
    const poll = (running, unsettled, suppressed = ["child"]) => {
      context.runningSessionIds = new Set(running);
      context.subagentsActiveSessionIds = new Set(unsettled);
      context.currentSuppressedCompletionSessionIdsRef.current = new Set(suppressed);
      vm.runInContext(code, context);
    };
    poll(["parent", "child"], ["parent"]);
    poll(["child"], ["parent"]); // Main idle, child active.
    poll([], ["parent"]); // Finished result waiting for delivery.
    poll(["parent"], []); // Parent answers the last report.
    assert.deepEqual([...unread], []);
    assert.deepEqual(notices, []);
    poll([], []);
    const seen = attended && Boolean(visibleSessionKey);
    assert.deepEqual([...unread.keys()], seen ? [] : ["parent"]);
    assert.deepEqual(notices, seen ? [] : [["parent"]]);
    poll([], []);
    assert.equal(notices.length, seen ? 0 : 1);

    // No subagent: the original running -> idle behavior remains.
    poll(["parent"], []); poll([], []);
    assert.equal(notices.length, seen ? 0 : 2);
    // Stop and later child completion stay silent, including an idle snapshot.
    poll(["parent", "child"], ["parent"]);
    poll(["child"], ["parent"], ["parent", "child"]);
    poll([], ["parent"], ["parent"]);
    poll([], [], ["parent"]);
    assert.deepEqual([...unread], []);
    assert.equal(notices.length, seen ? 0 : 2);
  }
});

test("session rows use one compact line without message counts", async () => {
  const React = await jiti.import("react");
  const { renderToStaticMarkup } = await jiti.import("react-dom/server");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const title = "A complete title " + "long enough to overflow ".repeat(5);
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session: { id: "example", name: title, firstMessage: "", modified: new Date(Date.now() - 120 * 60_000).toISOString(), messageCount: 987654 },
    isSelected: true,
    onClick() {},
  })));
  // 32px rows (Cursor's pitch); idle rows carry the faint dot.
  assert.match(html, /height:32px/);
  assert.match(html, /<span class="session-status-dot" data-status="idle" aria-hidden="true"><\/span>/);
  assert.doesNotMatch(html, /min-width:60px/);
  // Long titles fade out at the end instead of an ellipsis (Cursor; .fade-clip in globals.css).
  assert.match(html, /<span class="fade-clip">/);
  assert.ok(html.includes(`title="${title}"`));
  assert.match(html, />2h<\/span>/);
  assert.doesNotMatch(html, /987654|msgs|messagesCount/);
  assert.match(html, /class="session-row-meta"/);
  assert.doesNotMatch(html, /class="session-row-actions"/, "rows without actions keep their metadata");
  assert.doesNotMatch(html, /Keeping prompt cache warm/);
  const warm = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session: { id: "warm", name: "Warm", firstMessage: "", modified: new Date().toISOString(), messageCount: 1 },
    isSelected: false, cacheKeepaliveNextAt: Date.now() + 60_000, onClick() {},
  })));
  assert.match(warm, /aria-label="Keeping prompt cache warm · Next refresh /);
});

test("scrolling keeps the focused session and the viewport mounted without expanding the whole window", () => {
  for (const [scrollTop, focusedIndex] of [[0, 1999], [10000, 0]]) {
    const indices = getSessionListIndices(2000, scrollTop, 335, focusedIndex);
    const firstVisible = Math.floor(scrollTop / 32);
    const lastVisible = Math.ceil((scrollTop + 335) / 32) - 1;
    for (let index = firstVisible; index <= lastVisible; index++) assert.ok(indices.includes(index));
    assert.ok(indices.includes(focusedIndex));
    assert.equal(indices.length, 28);
    assert.equal(new Set(indices).size, indices.length);
    assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
  }
  assert.equal(getSessionListIndices(2000, 0, 335, 3).length, 27);
  const blurred = getSessionListIndices(2000, 10000, 335);
  assert.equal(blurred.length, 27);
  assert.ok(!blurred.includes(0));
});

test("session windows stay valid after a project shrinks and before the viewport is measured", () => {
  assert.deepEqual(getSessionListIndices(5, 80000, 335, 1999), [0, 1, 2, 3, 4]);
  assert.deepEqual(getSessionListIndices(0, 80000, 335, 1999), []);
  assert.equal(getSessionListIndices(2000, 0, 0).length, 35);
});

test("a row's state is one dot left of the title; waiting and error also replace the time with a word", async () => {
  const React = await jiti.import("react");
  const { renderToStaticMarkup } = await jiti.import("react-dom/server");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  const session = { id: "parked", name: "Parked", firstMessage: "", modified: new Date().toISOString(), messageCount: 1 };
  const render = (props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session, isSelected: false, onClick() {}, onTogglePin() {}, ...props,
  })));
  const slot = (html) => html.match(/class="session-row-status"[^>]*><span role="img" class="session-status-dot" data-status="(\w+)"/)?.[1];
  const awaiting = render({ isRunning: true, isAwaiting: true, statusReason: "Overwrite pinned?" });
  assert.equal(slot(awaiting), "awaiting");
  assert.match(awaiting, /<span class="session-status-word" data-status="awaiting">Waiting<\/span>/);
  assert.match(awaiting, /title="Parked\nWaiting: Overwrite pinned\?"/);
  assert.ok(awaiting.indexOf("session-row-status") < awaiting.indexOf(">Parked<"), "the dot sits before the title");
  const error = render({ isError: true, isUnread: true, statusReason: "401" });
  assert.equal(slot(error), "error");
  assert.match(error, /data-status="error">Error<\/span>/);
  assert.match(error, /title="Parked\nError: 401"/);
  const running = render({ isRunning: true });
  assert.equal(slot(running), "running");
  assert.doesNotMatch(running, /session-status-word/, "running and unread keep the time");
  assert.equal(slot(render({ isUnread: true })), "unread");
  assert.equal(slot(render({})), undefined);
  // Pinning is a hover action now (and in the long-press menu), not a mark in the title's slot.
  assert.match(render({ isPinned: true }), /class="session-row-actions"[^>]*><button type="button" class="session-row-pin"/);
  // The family's awaiting state rides the poll's own ids, like running does.
  assert.match(source, /isAwaiting=\{familySessions\.some\(\(session\) => awaitingInputSessionIds\.has\(session\.id\)\)\}/);
  assert.equal((source.match(/setAwaitingInputSessionIds\(\(current\) => sameIdSet\(current, data\.awaitingInputSessionIds\)\)/g) ?? []).length, 2);
  // Errors stay out of "show more" and auto-archive, like running and unread.
  assert.match(source, /const forcedIds = new Set\(\[\.\.\.activeSessionIds, \.\.\.unreadSessionIds, \.\.\.erroredSessionIds\]\)/);
  assert.match(source, /unreadIds: new Set\(\[\.\.\.unreadSessionIds, \.\.\.erroredSessionIds\]\)/);
});
}

// === SessionSidebar.archive.test.mjs ===
{
const jiti = sharedJiti;
const familyHelpers = await jiti.import("../lib/session-family.ts");
const { workspaceKeyOf } = await jiti.import("../lib/workspace-key.ts");
const { applyProjectOrderUpdate } = await jiti.import("../lib/project-groups.ts");
const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const { selectionFamilies } = await jiti.import("../lib/session-selection.ts");
const noop = () => {};
const reactDom = createRequire(import.meta.url)("react-dom");

function row(props) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(SessionItem, {
    session: { id: "root", modified: "2026-01-01T00:00:00.000Z", firstMessage: "Title" },
    isSelected: false, menuAt: { x: 20, y: 20 }, onClick: noop, onOpenInNewTab: noop,
    onTogglePin: noop, onToggleRead: noop, onToggleArchive: noop, onRequestDelete: noop, ...props,
  })));
}

test("session menu orders normal archive and manual-read actions, toggles labels, and disables running archives", (t) => {
  const previous = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { innerWidth: 1000, innerHeight: 800 };
  globalThis.document = { body: {} };
  const portal = t.mock.method(reactDom, "createPortal", (children, container) => {
    assert.equal(container, globalThis.document.body);
    return children;
  });
  t.after(() => {
    if (previous === undefined) delete globalThis.window; else globalThis.window = previous;
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
  });
  const html = row({});
  assert.equal(portal.mock.callCount(), 1);
  const items = [...html.matchAll(/<button[^>]*role="menuitem"[^>]*>([\s\S]*?)<\/button>/g)]
    .map((match) => match[1].replace(/<[^>]+>/g, "").trim());
  assert.deepEqual(items, ["Open in new tab", "Pin session", "Rename", "Mark as unread", "Archive", "Delete"]);
  assert.match(row({ isArchived: true, isUnread: true }), /Mark as read[\s\S]*Unarchive/);
  assert.match(row({ isRunning: true }), /role="menuitem" disabled=""[^>]*>[\s\S]*?Archive/);
  assert.doesNotMatch(html, /class="is-danger"[^>]*>[\s\S]*?Archive/);
  assert.doesNotMatch(row({ session: { id: "draft", transient: true, firstMessage: "Draft", modified: "2026-01-01T00:00:00.000Z" } }), />Archive</);
  const actions = source.slice(source.indexOf('{/* Action buttons'), source.indexOf('{menuAt &&'));
  assert.doesNotMatch(actions, /onToggleArchive/);
});

const ast = ts.createSourceFile("SessionSidebar.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}
function execute(node, scope) {
  return new Script(ts.transpileModule(`(${node.getText(ast)})`, { fileName: "inline.tsx", compilerOptions: { target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React } }).outputText)
    .runInNewContext(scope);
}
function callback(name, scope) {
  const declaration = find(ast, (node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === name);
  assert.ok(declaration, name);
  return execute(declaration.initializer.arguments[0], scope);
}
function workspaceRows(scope) {
  const archivedFamilies = scope.allFamilies.filter((family) => familyHelpers.isFamilyArchived(family, scope.archivedSessionIds, scope.runningSessionIds));
  const archivedOnlyProjectKeys = callback("archivedOnlyProjectKeys", { workspaceKeyOf, ...scope, archivedFamilies })();
  const familiesByProject = callback("familiesByProject", { workspaceKeyOf, allFamilies: scope.allFamilies })();
  const sidebarProjectEntries = scope.workspaceProjects.filter((project) => !archivedOnlyProjectKeys.has(project.key)).map((project) => ({ project }));
  return callback("workspaceRows", { ...familyHelpers, familiesByProject, WORKSPACE_SESSION_PREVIEW_LIMIT: 6, WORKSPACE_SESSION_PAGE_SIZE: 20, draggedProjectKey: null, selectionProjectKey: null, selectionFamilies, sidebarProjectEntries, ...scope })();
}

test("the actual virtual row model hides archived families, keeps cross-project subagents, and shows the scoped archive", () => {
  const sessions = Array.from({ length: 10 }, (_, i) => ({ id: String(i), cwd: "/p", modified: `2026-01-${String(10 - i).padStart(2, "0")}T00:00:00.000Z` }));
  sessions.push({ id: "child", cwd: "/other", modified: "2026-01-01T00:00:00.000Z", relation: { kind: "subagent", parentSessionId: "9" } });
  sessions.push({ id: "other", cwd: "/other", modified: "2026-01-01T00:00:00.000Z" });
  const scope = {
    allFamilies: familyHelpers.listSessionFamilies(sessions),
    workspaceProjects: [{ key: "/p", root: "/p" }, { key: "/other", root: "/other" }],
    selectedProject: { key: "/p", root: "/p" }, selectedSessionId: "8", singleProject: false,
    expandedWorkspaceKeys: new Set(["/p", "/other"]), defaultExpandedWorkspaceKeys: new Set(),
    workspaceSessionLimits: {}, archiveView: false, expandedArchiveProjectKeys: new Set(),
    archivedSessionIds: { "0": "2026-02-01T00:00:00.000Z", other: "2026-02-01T00:00:00.000Z" },
    runningSessionIds: new Set(["child"]), activeSessionIds: new Set(["child"]), erroredSessionIds: new Set(), unreadSessionIds: new Set(["7"]), pinnedSessionIds: ["1"],
  };
  const dragging = workspaceRows({ ...scope, draggedProjectKey: "/p" });
  assert.deepEqual(Array.from(dragging, (r) => r.project?.key), ["/p"], "drag only collapses the source group, without changing expansion storage");
  assert.ok(!workspaceRows(scope).some((r) => r.kind === "workspace" && r.project.key === "/other"), "a fully archived project leaves the main list");
  assert.ok(workspaceRows({ ...scope, selectedProject: { key: "/other", root: "/other" } }).some((r) => r.kind === "workspace" && r.project.key === "/other"), "the current project stays listed");
  assert.equal(scope.expandedWorkspaceKeys.has("/p"), true);
  const normal = workspaceRows(scope);
  assert.deepEqual(Array.from(normal.filter((r) => r.kind === "session"), (r) => r.family.root.id), ["2", "3", "4", "5", "6", "7", "8", "9"]);
  assert.equal(normal.find((r) => r.kind === "session" && r.family.root.id === "9").family.subagents[0].id, "child");
  assert.deepEqual(Array.from(workspaceRows({ ...scope, archiveView: true }), (r) => r.kind), ["workspace", "workspace"], "archive projects start folded");
  const archived = workspaceRows({ ...scope, archiveView: true, expandedArchiveProjectKeys: new Set(["/p", "/other"]) });
  assert.deepEqual(Array.from(archived.filter((r) => r.kind === "session"), (r) => r.family.root.id), ["0", "other"]);
  const single = workspaceRows({ ...scope, archiveView: true, singleProject: true });
  assert.deepEqual(Array.from(single.filter((r) => r.kind === "session"), (r) => r.family.root.id), ["0"]);
  const expanded = workspaceRows({ ...scope, archivedSessionIds: {}, pinnedSessionIds: [], selectedSessionId: null, runningSessionIds: new Set(), activeSessionIds: new Set(), unreadSessionIds: new Set(), workspaceSessionLimits: { "/p": 26 } });
  assert.ok(expanded.some((r) => r.kind === "showLess"));
  assert.ok(!workspaceRows({ ...scope, archivedSessionIds: {} }).some((r) => r.kind === "showLess"));
  const allArchived = Object.fromEntries(sessions.map((s) => [s.id, "2026-02-01T00:00:00.000Z"]));
  const archivePage = { ...scope, archiveView: true, expandedArchiveProjectKeys: new Set(["/p"]), archivedSessionIds: allArchived, selectedSessionId: null, runningSessionIds: new Set(), activeSessionIds: new Set(), unreadSessionIds: new Set() };
  const paged = workspaceRows(archivePage);
  assert.equal(paged.filter((r) => r.kind === "session").length, 6, "archive pages like the main list");
  assert.equal(paged.find((r) => r.kind === "showMore").limitKey, "archive:/p");
  assert.equal(workspaceRows({ ...archivePage, workspaceSessionLimits: { "/p": 26 } }).filter((r) => r.kind === "session").length, 6, "main-list window does not leak into the archive");
  assert.equal(workspaceRows({ ...archivePage, workspaceSessionLimits: { "archive:/p": 26 } }).filter((r) => r.kind === "session").length, 10);
});

test("archive and unarchive are optimistic before the single request resolves, then reload and surface refusals", async () => {
  let archived = { unrelated: "2026-01-01T00:00:00.000Z" };
  let pinned = ["root", "unrelated"];
  const requests = [];
  const events = [];
  let resolveRequest;
  let fail = false;
  const update = callback("updateSessionSidebarState", {
    setArchivedSessionIds(edit) { archived = edit(archived); events.push("archived"); },
    setPinnedSessionIds(edit) { pinned = edit(pinned); events.push("pinned"); },
    fetch(url, options) { requests.push({ url, body: JSON.parse(options.body) }); return new Promise((resolve) => { resolveRequest = resolve; }); },
    async loadSessions() {
      events.push("reload");
      if (fail) archived = { root: "2026-01-01T00:00:00.000Z" };
    },
    setError(message) { events.push(message); },
  });
  const archiving = update("root", { archived: true });
  assert.ok(Number.isFinite(Date.parse(archived.root)), "archive flag is set before the response");
  assert.equal(archived.unrelated, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(pinned, ["unrelated"], "optimistic archive clears its pin only");
  assert.deepEqual(requests, [{ url: "/api/sessions/root", body: { archived: true } }]);
  assert.ok(!events.includes("reload"));
  resolveRequest({ ok: true });
  await archiving;
  assert.equal(events.at(-1), "reload");

  events.length = 0;
  fail = true;
  const unarchiving = update("root", { archived: false });
  assert.equal(Object.hasOwn(archived, "root"), false, "unarchive flag clears before the response");
  assert.deepEqual(pinned, ["unrelated"]);
  resolveRequest({ ok: false, json: async () => ({ error: "Archive refused" }) });
  await unarchiving;
  assert.ok(archived.root, "reload restores authoritative state on refusal");
  assert.deepEqual(events, ["archived", "reload", "Archive refused"]);

  requests.length = 0;
  fail = false;
  const bulk = update(["root", "second"], { archived: true });
  assert.deepEqual(requests, [{ url: "/api/sessions", body: { ids: ["root", "second"], archived: true } }]);
  assert.equal(archived.root, archived.second);
  resolveRequest({ ok: true });
  await bulk;
});

test("relative project moves are optimistic and queued, then reconcile pending intentions and surface failure", async () => {
  let order = ["a", "b", "c"];
  let serverOrder = [...order];
  const pendingProjectOps = { current: [] };
  const projectWriteQueue = { current: Promise.resolve() };
  const requests = [];
  const events = [];
  const update = callback("updateProjectOrder", {
    pendingProjectOps, projectWriteQueue, applyProjectOrderUpdate,
    setProjectOrder(edit) { order = edit(order); },
    fetch(url, options) {
      const body = JSON.parse(options.body);
      return new Promise((resolve) => requests.push({ url, body, resolve }));
    },
    async loadSessions() {
      order = pendingProjectOps.current.reduce(applyProjectOrderUpdate, serverOrder);
      events.push("reload");
    },
    setError(message) { events.push(message); },
  });
  update({ move: "a", after: "b" });
  const firstWrite = projectWriteQueue.current;
  update({ move: "c", before: "b" });
  assert.deepEqual(order, ["c", "b", "a"], "both intentions render before any response");
  await Promise.resolve();
  assert.equal(requests.length, 1, "one in-flight relative write per browser");
  assert.deepEqual(requests[0].body, { move: "a", after: "b" });
  requests[0].resolve({ ok: false, json: async () => ({ error: "Move refused" }) });
  await firstWrite;
  assert.deepEqual(events, ["reload", "Move refused"]);
  assert.deepEqual(order, ["a", "c", "b"], "failed move rolls back, next intention remains optimistic");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, { move: "c", before: "b" });
  serverOrder = applyProjectOrderUpdate(serverOrder, requests[1].body);
  requests[1].resolve({ ok: true });
  await projectWriteQueue.current;
  assert.deepEqual(order, serverOrder);
  assert.equal(pendingProjectOps.current.length, 0);
});

test("the archive view exits when its relevant count becomes zero, and the project switcher has no archive icons", () => {
  const effect = find(ast, (node) => ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect"
    && node.arguments[1]?.getText(ast) === "[archiveView, archivedCount]");
  assert.ok(effect, "count changes must trigger the exit effect");
  for (const [archiveView, archivedCount, expected] of [[true, 0, false], [true, 1, undefined], [false, 0, undefined]]) {
    let next;
    execute(effect.arguments[0], { archiveView, archivedCount, setArchiveView(value) { next = value; } })();
    assert.equal(next, expected);
  }
  const dropdown = source.slice(source.indexOf("{workspaceProjects.map((project) =>"), source.indexOf("{/* Single-project mode: this list"));
  assert.doesNotMatch(dropdown, /archiveProject|<ArchiveIcon \/>/);
});

test("selection expands the entire scoped project including pins without changing other previews", () => {
  const sessions = Array.from({ length: 25 }, (_, i) => ({ id: String(i), cwd: "/p", modified: `2026-01-${String(26 - i).padStart(2, "0")}T00:00:00.000Z` }));
  const scope = {
    allFamilies: familyHelpers.listSessionFamilies(sessions), workspaceProjects: [{ key: "/p", root: "/p" }],
    selectedProject: { key: "/p", root: "/p" }, selectedSessionId: null, singleProject: false,
    expandedWorkspaceKeys: new Set(), defaultExpandedWorkspaceKeys: new Set(), workspaceSessionLimits: {},
    archiveView: false, expandedArchiveProjectKeys: new Set(), archivedSessionIds: {},
    runningSessionIds: new Set(), activeSessionIds: new Set(), erroredSessionIds: new Set(), unreadSessionIds: new Set(), pinnedSessionIds: ["24"], selectionProjectKey: "/p",
  };
  const rows = workspaceRows(scope);
  assert.equal(rows.filter((row) => row.kind === "session").length, 25);
  assert.ok(!rows.some((row) => row.kind === "showMore" || row.kind === "showLess"));
  assert.equal(workspaceRows({ ...scope, selectionProjectKey: null }).filter((row) => row.kind === "session").length, 0);
});

test("selection rows have native labelled checkboxes instead of menus and hover actions, with running tooltips", () => {
  const html = row({ selection: { checked: true, disabled: false, onToggle: noop } });
  assert.match(html, /type="checkbox"[^>]*aria-label="Select Title"[^>]*checked=""/);
  assert.doesNotMatch(html, /session-row-actions|session-row-pin|role="menu"/);
  const running = row({ isRunning: true, selection: { checked: false, disabled: true, onToggle: noop } });
  assert.match(running, /Stop running sessions in this family before selecting/);
  assert.match(running, /type="checkbox"[^>]*disabled=""/);
});

test("selection row clicks toggle with Shift and never navigate or open a second tab", () => {
  const click = find(ast, (node) => ts.isJsxAttribute(node) && node.name.getText(ast) === "onClick"
    && node.initializer?.expression?.getText(ast).includes("selection.onToggle(e.shiftKey)"));
  assert.ok(click);
  const toggles = [];
  const handler = (disabled) => execute(click.initializer.expression, {
    selection: { disabled, onToggle: (shift) => toggles.push(shift) }, isLongPressRef: { current: false },
    onClick: () => assert.fail("selection must not navigate"), renaming: false,
  });
  handler(false)({ shiftKey: false });
  handler(false)({ shiftKey: true });
  handler(true)({ shiftKey: false });
  assert.deepEqual(toggles, [false, true]);
});

test("entering a project starts an empty view-scoped selection, and Escape cancels unless busy", () => {
  const declaration = find(ast, (node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === "beginSelection");
  let selection;
  let projectsOpen = false;
  execute(declaration.initializer, {
    archiveView: true, setSelection: (value) => { selection = value; },
    setProjectsOpen: (value) => { projectsOpen = value; }, setSessionSearchOpen: noop,
    setSessionMenu: noop, setProjectMenu: noop, setDeleteConfirm: noop,
  })("/project");
  assert.equal(selection.projectKey, "/project");
  assert.equal(selection.archiveView, true);
  assert.equal(selection.ids.size, 0);
  assert.equal(selection.anchor, null);
  assert.equal(projectsOpen, true);
  const escape = find(ast, (node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === "escape");
  for (const selectionBusy of [false, true]) {
    let cancelled = false;
    const handle = execute(escape.initializer, { selectionBusy, setSelection: () => { cancelled = true; }, isImeComposing: () => false, isModalDialogOpen: () => false });
    const key = (name, defaultPrevented = false) => ({ key: name, defaultPrevented, preventDefault() { this.defaultPrevented = true; } });
    handle(key("Enter"));
    assert.equal(cancelled, false);
    // An Escape a menu, field or confirm already took is not the selection's.
    handle(key("Escape", true));
    assert.equal(cancelled, false);
    // Consumed either way, so the phone drawer around it stays open.
    const escapeEvent = key("Escape");
    handle(escapeEvent);
    assert.equal(cancelled, !selectionBusy);
    assert.equal(escapeEvent.defaultPrevented, true);
  }
});

test("selection toolbar exposes tri-state select-all, disables empty actions, and switches Archive to Restore", () => {
  const bar = find(ast, (node) => ts.isJsxElement(node)
    && node.openingElement.attributes.properties.some((attr) => ts.isJsxAttribute(attr)
      && attr.name.getText(ast) === "className" && attr.initializer?.text === "sidebar-section-row sidebar-selection-bar"));
  assert.ok(bar);
  for (const archiveView of [false, true]) {
    let selection = { ids: new Set(["a"]) };
    const element = execute(bar, {
      React, selectionBusy: false, archiveView, ToolbarIconButton: "button",
      selectionSummary: { ids: [], all: false, indeterminate: true }, eligibleSelectionIds: ["a", "b"],
      t: (key) => key, setSelection: (edit) => { selection = edit(selection); },
      archiveSelection: noop, setDeleteConfirm: noop,
    });
    const input = element.props.children[0].props.children[0];
    const domInput = {};
    input.props.ref(domInput);
    assert.equal(domInput.indeterminate, true);
    input.props.onChange();
    assert.deepEqual([...selection.ids], ["a", "b"]);
    const [archive, del] = element.props.children[1].props.children;
    assert.equal(archive.props.children, archiveView ? "sidebar.restore" : "sidebar.archive");
    assert.equal(archive.props.disabled, true);
    assert.equal(del.props.disabled, true);
  }
});

test("bulk delete closes only successful ids, exits selection, reloads once, then shows failures in the delete popover", async () => {
  const declaration = find(ast, (node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === "deleteSelection");
  const events = [];
  const operation = execute(declaration.initializer, {
    selectionBusy: false, setSelectionBusy: noop,
    fetch: async (url, options) => {
      assert.equal(url, "/api/sessions");
      assert.equal(options.method, "DELETE");
      assert.deepEqual(JSON.parse(options.body), { ids: ["a", "b"] });
      return { ok: true, json: async () => ({ results: [{ id: "a", ok: true }, { id: "b", ok: false, error: "A child session that must be updated is running", code: "child_running" }] }) };
    },
    onSessionDeleted: (id) => events.push(`closed:${id}`),
    setSelection: (value) => { assert.equal(value, null); events.push("exit"); },
    loadSessions: async () => events.push("reload"),
    allSessions: [{ id: "b", name: "Parent" }], getSessionDisplayTitle: (session) => session.name,
    deleteRefusalText: (_t, result) => result.code,
    setDeleteConfirm: (value) => value && events.push(value),
    setError: (error) => events.push(`error:${error}`), t: (key, values) => `${key}:${values?.count}`,
  });
  await operation(["a", "b"], { x: 10, y: 20 });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), ["closed:a", "exit", "reload",
    { kind: "deleteFailed", x: 10, y: 20, title: "sidebar.deleteSessionsFailed:1", detail: "Parent: child_running" }]);
});

test("eligibility changes reconcile the stored selection rather than only masking its summary", () => {
  const effect = find(ast, (node) => ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect"
    && node.arguments[1]?.getText(ast) === "[eligibleSelectionIds]");
  assert.ok(effect);
  let selection = { ids: new Set(["a", "b"]), anchor: "b" };
  const reconcileSessionSelection = (current, eligible) => ({ ...current,
    ids: new Set([...current.ids].filter((id) => eligible.includes(id))), anchor: eligible.includes(current.anchor) ? current.anchor : null });
  for (const eligibleSelectionIds of [["a"], ["a", "b"]]) execute(effect.arguments[0], {
    eligibleSelectionIds, reconcileSessionSelection, setSelection: (edit) => { selection = edit(selection); },
  })();
  assert.deepEqual([...selection.ids], ["a"]);
  assert.equal(selection.anchor, null);
});
}

// === SessionSidebar.read-retry.test.mjs ===
{
const setImmediate = _setImmediatePromise;
const { withoutReadMarks } = await createJiti(import.meta.url).import("../lib/unread-state.ts");

const text = readFileSync(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("SessionSidebar.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}
function execute(code, scope) {
  return new Script(ts.transpileModule(`(${code})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText).runInNewContext(scope);
}
const manualRef = find(ast, (node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === "manualReadIdsRef");
// The row's Mark as read (also a phone tab menu's): `toggleFamilyRead(family)`.
const toggle = find(ast, (node) => ts.isVariableDeclaration(node) && node.name.getText(ast) === "toggleFamilyRead");
const effect = find(ast, (node) => ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.arguments[0]?.getText(ast).includes("let stopped = false;"));

for (const missedRunning of [false, true]) {
  test(`manual read retries keep the click-time boundary (${missedRunning ? "running snapshot lost" : "server refused while running"})`, async () => {
    const timers = [];
    const requests = [];
    const sharedReadAt = {};
    let step = 0;
    const scope = {
      AbortController, Set, Map, Math, JSON,
      useRef: (value) => ({ current: value }),
      performance: { now: () => 10 },
      document: { visibilityState: "visible", hasFocus: () => true, addEventListener() {}, removeEventListener() {} },
      hasRecentAttention: () => true, lastInputAtRef: { current: 1 }, visibleReadIdsRef: { current: [] },
      readSnapshotRef: { current: { serverNow: 150, receivedAt: 0, readAt: {}, completedAt: { root: 100 }, pendingIds: new Set() } },
      runningPollAuthoritativeRef: { current: false }, currentSuppressedCompletionSessionIdsRef: { current: new Set() }, sessionListVersionRef: { current: 1 },
      RUNNING_SESSIONS_POLL_MS: 2500, HIDDEN_RUNNING_SESSIONS_POLL_MS: 30000,
      setTimeout: (fn) => { timers.push(fn); return 1; }, clearTimeout() {}, loadSessions() {},
      withoutReadMarks: (marks) => marks, sameIdSet: (current) => current, sameTimes: (current) => current,
      family: { root: { id: "root" }, subagents: [] }, unreadMarks: new Map([["root", 100]]), erroredSessionIds: new Set(),
      markSessionFamilyRead: () => new Set(),
      fetch: async (_url, options) => {
        const body = options.body ? JSON.parse(options.body) : null;
        requests.push(body);
        step += 1;
        if (step === 1 && missedRunning) throw new Error("offline");
        const running = step === 1;
        if (!running && body) for (const id of body.readSessionIds) sharedReadAt[id] = body.observedAt;
        return { ok: true, json: async () => ({ serverNow: 100 + step * 100, sessionListVersion: 1, runningSessionIds: running ? ["root"] : [], completedAt: running ? {} : { root: 300 }, readAt: { ...sharedReadAt } }) };
      },
    };
    scope.manualReadIdsRef = execute(manualRef.initializer.getText(ast), scope);
    for (const name of ["UnreadMarks", "SubagentsActiveSessionIds", "RunningSessionIds", "AwaitingInputSessionIds", "AwaitingInputReasons", "SharedReadAt", "CacheKeepaliveSessions"]) scope[`set${name}`] = () => {};
    execute(toggle.initializer.getText(ast), scope)(scope.family);
    const cleanup = execute(effect.arguments[0].getText(ast), scope)();
    await setImmediate();
    for (let i = 0; i < 3; i++) { timers.shift()(); await setImmediate(); }
    assert.equal(requests[0].observedAt, 150);
    assert.ok(requests.filter(Boolean).every((request) => request.observedAt === 150), "retries must not borrow a newer poll's time");
    assert.equal(sharedReadAt.root, 150);
    assert.ok(sharedReadAt.root < 300, "the new reply stays unread in every browser");
    assert.equal(scope.manualReadIdsRef.current.size, 0, "acknowledging the old read ends its retry");
    cleanup();
  });
}

test("polls send known read versions and retain omitted reads while adopting updates and explicit deletion", async () => {
  const timers = [], requests = [];
  const initialReads = { root: 200 };
  let marks = new Map([["root", 100]]);
  const responses = [
    { readAtVersion: "v1", completedAtVersion: 1 },
    { readAtVersion: "v2", readAt: { root: 250 }, completedAtVersion: 2, completedAt: {} },
    { readAtVersion: "v2" },
    { readAtVersion: "v3", readAt: {} },
  ];
  const scope = {
    AbortController, Set, Map, Math, JSON, URLSearchParams,
    performance: { now: () => 10 }, document: { visibilityState: "visible", hasFocus: () => true, addEventListener() {}, removeEventListener() {} },
    hasRecentAttention: () => true, lastInputAtRef: { current: 1 }, visibleReadIdsRef: { current: [] }, manualReadIdsRef: { current: new Map() },
    readSnapshotRef: { current: { serverNow: 200, receivedAt: 0, readAtVersion: "v1", readAt: initialReads, completedAt: { root: 190 }, completedAtVersion: 1, pendingIds: new Set() } },
    runningPollAuthoritativeRef: { current: false }, currentSuppressedCompletionSessionIdsRef: { current: new Set() }, sessionListVersionRef: { current: 1 },
    RUNNING_SESSIONS_POLL_MS: 2500, HIDDEN_RUNNING_SESSIONS_POLL_MS: 30000,
    setTimeout: (fn) => { timers.push(fn); return 1; }, clearTimeout() {}, loadSessions() {},
    withoutReadMarks, sameIdSet: (current) => current, sameTimes: (current) => current,
    fetch: async (url, options) => {
      requests.push({ url, body: options.body ? JSON.parse(options.body) : null });
      return { ok: true, json: async () => ({ serverNow: 200 + requests.length * 50, sessionListVersion: 1, ...responses.shift() }) };
    },
  };
  for (const name of ["SubagentsActiveSessionIds", "RunningSessionIds", "AwaitingInputSessionIds", "CacheKeepaliveSessions"]) scope[`set${name}`] = () => {};
  scope.setUnreadMarks = (update) => { marks = update(marks); };
  const cleanup = execute(effect.arguments[0].getText(ast), scope)();
  await setImmediate();
  assert.equal(new URL(requests[0].url, "http://localhost").searchParams.get("readAtVersion"), "v1");
  assert.equal(new URL(requests[0].url, "http://localhost").searchParams.get("completedAtVersion"), "1");
  assert.equal(scope.readSnapshotRef.current.completedAt.root, 190);
  assert.equal(scope.readSnapshotRef.current.readAt, initialReads);
  assert.equal(marks.size, 0, "omission must still clear stale local markers using the known reads");
  scope.visibleReadIdsRef.current = ["root"];
  timers.shift()(); await setImmediate();
  assert.equal(requests[1].body.readAtVersion, "v1");
  assert.equal(requests[1].body.completedAtVersion, 1);
  assert.deepEqual(Object.keys(scope.readSnapshotRef.current.completedAt), []);
  assert.equal(scope.readSnapshotRef.current.readAt.root, 250);
  scope.visibleReadIdsRef.current = [];
  timers.shift()(); await setImmediate();
  assert.equal(new URL(requests[2].url, "http://localhost").searchParams.get("readAtVersion"), "v2");
  assert.equal(scope.readSnapshotRef.current.readAt.root, 250);
  assert.equal(new URL(requests[2].url, "http://localhost").searchParams.get("completedAtVersion"), "2");
  marks.set("root", 300);
  timers.shift()(); await setImmediate();
  assert.deepEqual(Object.keys(scope.readSnapshotRef.current.readAt), []);
  assert.equal(marks.get("root"), 300);
  assert.equal(scope.readSnapshotRef.current.readAtVersion, "v3");
  cleanup();
});
}

// === SessionSidebar.reveal.test.mjs ===
{
const { sessionRevealScrollTop } = await createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true }).import("./SessionSidebar.tsx");
const source = readFileSync(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const code = source.slice(source.indexOf("  // \"Show in sidebar\" (a chat tab's menu)"), source.indexOf("  const pinnedActivity ="));
const script = new Script(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText);
const family = { root: { id: "root", cwd: "/project" }, subagents: [{ id: "side" }] };
function fixture(overrides = {}) {
  const scope = {
    Set, revealRequest: { sessionId: "side", nonce: 1 }, openRevealRef: { current: { nonce: null, done: false } },
    loading: false, sessionListVersion: 1, selectionProjectKey: null,
    allFamilies: [family], archivedMemberIds: new Set(), archiveView: false, pinnedFamilies: [], pinnedOpen: false,
    projectsOpen: true, singleProject: false, selectedProject: { key: "/project" }, expandedArchiveProjectKeys: new Set(),
    expandedWorkspaceKeys: new Set(), defaultExpandedWorkspaceKeys: new Set(), workspaceRows: [], listViewportH: 104,
    listScrollRef: { current: { scrollTop: 0, clientHeight: 104 } }, pinnedListRef: { current: { scrollTop: 0, clientHeight: 26 } },
    flatView: false, workspaceKeyOf: () => "/project", folderKeyByProject: new Map(), sessionRevealScrollTop, setListScrollTop() {}, useLayoutEffect: (fn) => fn(), ...overrides,
  };
  for (const [setter, key] of [["setPinnedOpen", "pinnedOpen"], ["setProjectsOpen", "projectsOpen"], ["setExpandedWorkspaceKeys", "expandedWorkspaceKeys"], ["setExpandedArchiveProjectKeys", "expandedArchiveProjectKeys"], ["setSelectedCwd", "cwd"]]) scope[setter] = (v) => { scope[key] = v; };
  return { scope, render: () => script.runInNewContext(scope) };
}
test("Show in sidebar waits for the list (search is a dialog over it), expands the family root and scrolls only once", () => {
  const f = fixture({ loading: true });
  f.render();
  assert.equal(f.scope.expandedWorkspaceKeys.size, 0);
  f.scope.loading = false;
  f.render(); assert.ok(f.scope.expandedWorkspaceKeys.has("/project"));
  f.scope.workspaceRows = [...Array.from({ length: 20 }, () => ({ kind: "workspace" })), { kind: "session", family }];
  f.render(); assert.equal(f.scope.listScrollRef.current.scrollTop, 604);
  f.scope.listScrollRef.current.scrollTop = 0;
  f.scope.expandedWorkspaceKeys = new Set();
  f.render(); assert.equal(f.scope.listScrollRef.current.scrollTop, 0);
  assert.equal(f.scope.expandedWorkspaceKeys.size, 0);
});
test("reveal unfolds a collapsed folder group and its project together", () => {
  const key = "folder-group:/batch";
  const f = fixture({ folderKeyByProject: new Map([["/project", key]]) });
  f.render();
  assert.deepEqual([...f.scope.expandedWorkspaceKeys], ["/project", key]);
});
test("pinned roots unfold; archive and single-project navigation retain their boundaries", () => {
  const pinned = fixture({ pinnedFamilies: [family] });
  pinned.render(); assert.equal(pinned.scope.pinnedOpen, true);
  pinned.render(); assert.equal(pinned.scope.openRevealRef.current.done, true);
  const archived = fixture({ archivedMemberIds: new Set(["root"]) });
  archived.render(); assert.equal(archived.scope.expandedWorkspaceKeys.size, 0);
  archived.scope.archiveView = true; archived.render();
  assert.ok(archived.scope.expandedArchiveProjectKeys.has("/project"));
  const single = fixture({ singleProject: true, selectedProject: { key: "/other" } });
  single.render(); assert.equal(single.scope.cwd, "/project");
});
test("the status grouping reveals the family's row in place, without unfolding projects", () => {
  const scrolled = [];
  const row = { scrollIntoView: (options) => scrolled.push(options) };
  const list = { querySelector: (selector) => selector === '[data-family-id="root"]' ? row : null };
  const f = fixture({ flatView: true, projectsOpen: false, listScrollRef: { current: list }, CSS: { escape: (id) => id } });
  f.render();
  assert.deepEqual(scrolled.map((options) => options.block), ["nearest"]);
  assert.equal(f.scope.projectsOpen, false);
  assert.equal(f.scope.expandedWorkspaceKeys.size, 0);
  f.render();
  assert.equal(scrolled.length, 1, "once per request");
  f.scope.revealRequest = { sessionId: "side", nonce: 2 };
  f.render();
  assert.equal(scrolled.length, 2, "a new request reveals again");
});
test("reveal leaves fully visible rows and uses nearest edges for clipped rows", () => {
  assert.equal(sessionRevealScrollTop(1, 0, 104), 0);
  assert.equal(sessionRevealScrollTop(1, 40, 104), 32);
  assert.equal(sessionRevealScrollTop(3, 0, 100), 28);
});

test("no request, no reveal: switching sessions leaves the sidebar alone", () => {
  const f = fixture({ revealRequest: null });
  f.render();
  assert.equal(f.scope.expandedWorkspaceKeys.size, 0);
  assert.equal(f.scope.pinnedOpen, false);
});
}

// === SessionSidebar.review.test.mjs ===
{
const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const file = ts.createSourceFile("SessionSidebar.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}
function declaration(name) {
  const node = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === name);
  assert.ok(node, name);
  return node;
}
function evaluate(node, bindings) {
  const js = ts.transpileModule(`return (${node.getText(file)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Execute the real hook callback with deferred HTTP replies and React-style state updates.
function renameHarness(reload = true) {
  let names = new Map([["p", "original"], ["other", "other-original"]]);
  const server = new Map(names);
  const pendingProjectRenames = evaluate(declaration("pendingProjectRenames").initializer, { useRef: (current) => ({ current }) });
  const projectRenameQueues = evaluate(declaration("projectRenameQueues").initializer, { useRef: (current) => ({ current }) });
  const responses = new Map();
  const calls = [];
  const errors = [];
  const bindings = {
    pendingProjectRenames, projectRenameQueues,
    setProjectNames: (update) => { names = update(names); },
    setError: (error) => errors.push(error),
    loadSessions: async () => { if (reload && !pendingProjectRenames.current) names = new Map(server); },
    fetch: async (_url, options) => {
      const { projectKey, name } = JSON.parse(options.body);
      calls.push(name);
      const response = await responses.get(name).promise;
      if (response.ok) server.set(projectKey, name);
      return response;
    },
  };
  return {
    calls, errors, server, pendingProjectRenames, projectRenameQueues,
    get names() { return names; },
    submit: (name, key = "p") => {
      responses.set(name, Promise.withResolvers());
      return evaluate(declaration("renameProject").initializer.arguments[0], { ...bindings, projectNames: names })(key, name);
    },
    reply: (name, ok) => responses.get(name).resolve({ ok, status: ok ? 200 : 500, json: async () => ({ error: `refused ${name}` }) }),
  };
}

test("same-project renames serialize even when the newer HTTP reply is ready first", async () => {
  const h = renameHarness();
  const first = h.submit("older");
  const second = h.submit("newer");
  assert.equal(h.names.get("p"), "newer", "both submissions apply optimistically");
  await flush();
  assert.deepEqual(h.calls, ["older"], "the newer PATCH must not start yet");
  h.reply("newer", true); // A concurrent implementation would persist this before the older request.
  await flush();
  assert.equal(h.server.get("p"), "original");
  h.reply("older", true);
  await Promise.all([first, second]);
  assert.deepEqual(h.calls, ["older", "newer"]);
  assert.equal(h.server.get("p"), "newer");
  assert.equal(h.names.get("p"), "newer");
  assert.equal(h.pendingProjectRenames.current, 0);
  assert.equal(h.projectRenameQueues.current.size, 0);
});

test("queued failures roll back to the last confirmed name, not a failed optimistic name", async () => {
  for (const firstOk of [false, true]) {
    for (const secondOk of [false, true]) {
      const h = renameHarness(false); // Also restore correctly if the reconciliation GET fails.
      const first = h.submit("older");
      const second = h.submit("newer");
      await flush();
      h.reply("older", firstOk);
      await first;
      await flush();
      assert.equal(h.names.get("p"), "newer", "an earlier failure cannot discard the latest intent");
      h.reply("newer", secondOk);
      await second;
      const expected = secondOk ? "newer" : firstOk ? "older" : "original";
      assert.equal(h.names.get("p"), expected);
      assert.equal(h.server.get("p"), expected);
      assert.equal(h.errors.length, Number(!firstOk) + Number(!secondOk));
      assert.equal(h.pendingProjectRenames.current, 0);
      assert.equal(h.projectRenameQueues.current.size, 0);
    }
  }
});

test("a different project's write is independent and a single failure restores its alias", async () => {
  const h = renameHarness();
  const first = h.submit("older");
  const other = h.submit("other-new", "other");
  await flush();
  assert.deepEqual(h.calls, ["older", "other-new"]);
  h.reply("other-new", false);
  await other;
  assert.equal(h.names.get("other"), "other-original");
  assert.equal(h.names.get("p"), "older");
  h.reply("older", true);
  await first;
});

const { getSessionListIndices } = await createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true }).import("./SessionSidebar.tsx");

test("virtualization retains the renaming project as well as the focused session across scrolls", () => {
  const workspaceRows = Array.from({ length: 2000 }, (_, index) => index % 20 === 0
    ? { kind: "workspace", project: { key: `p${index}` } }
    : { kind: "session", family: { root: { id: `s${index}` } } });
  for (const renamingProjectKey of ["p0", "p1980"]) {
    for (const listScrollTop of [0, 10000, 50000]) {
      const indices = evaluate(declaration("virtualIndices").initializer, {
        getSessionListIndices, workspaceRows, listScrollTop, listViewportH: 335,
        focusedSessionId: "s1999", renamingProjectKey,
      });
      assert.ok(indices.includes(workspaceRows.findIndex((row) => row.project?.key === renamingProjectKey)));
      assert.ok(indices.includes(1999));
      assert.ok(indices.length <= 31, "retain rows, not the entire intervening range");
      assert.equal(new Set(indices).size, indices.length);
      assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
    }
  }
  assert.deepEqual(getSessionListIndices(5, 10000, 335, 0, 0), [0, 1, 2, 3, 4]);
  assert.deepEqual(getSessionListIndices(0, 10000, 335, 0, 0), []);
});

test("project menus clamp using their measured height on desktop, phone, and in the archive", () => {
  const expression = find(file, (node) => ts.isBinaryExpression(node) && node.left.getText(file) === "projectMenu"
    && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken);
  assert.ok(expression);
  for (const archiveView of [false, true]) {
    for (const [innerHeight, rowHeight] of [[900, 28], [640, 32]]) {
      const projectMenu = { key: "p", cwd: "/p", x: 30, y: innerHeight - 5 };
      const noop = () => {};
      let savedPaths = ["/p", "/keep"];
      const menu = evaluate(expression.right, {
        pinnedCwds: savedPaths, recentProjects: archiveView ? [{ key: "p" }] : [],
        projectFor: (cwd) => ({ key: cwd.slice(1) }), onUpdatePinnedCwds: (update) => { savedPaths = update(savedPaths); },
        React, projectMenu, archiveView, window: { innerWidth: 390, innerHeight },
        projectActivity: new Map(), archiveOlderFamilies: () => [], archivedFamilies: [],
        workspaceProjects: [{ key: "p" }], menuProjects: [{ key: "p" }], singleProject: false,
        folderKeyByProject: new Map(), workspaceKeyOf: (session) => session.projectKey,
        selectionBusy: false, beginSelection: noop, t: (key) => key, ArchiveIcon: noop,
        setProjectMenu: noop, setSelectedCwd: noop, setExplorerOpen: noop, saveExplorerOpen: noop,
        setRenamingProjectKey: noop, moveProject: noop, pinnedProjects: [], setProjectPinned: noop, updateSessionSidebarState: noop, setDeleteConfirm: noop,
      });
      const items = menu.props.children.flat(Infinity).filter((child) => child?.props?.role === "menuitem");
      assert.equal(items.length, archiveView ? 3 : 8, "includes all disabled items");
      const remove = items.find((item) => item.props.children === "sidebar.removeEmptyProject");
      if (archiveView) assert.equal(remove, undefined, "a project with history cannot be forgotten");
      else {
        remove.props.onClick();
        assert.deepEqual(savedPaths, ["/keep"], "forget only the empty project, without accessing its directory");
      }
      // Supply the DOM measurement including the actual row count, padding and borders.
      const element = { offsetHeight: items.length * rowHeight + 10, style: {} };
      menu.props.ref(element);
      const top = Number.parseFloat(element.style.top);
      assert.ok(top >= 4);
      assert.equal(top + element.offsetHeight, innerHeight - 4);
      assert.equal(menu.props.style.overflowY, "auto", "short viewports can still reach every item");
      menu.props.ref(null); // React's unmount ref callback is harmless.
    }
  }
});
}

// === SessionSidebar.worktree.test.mjs ===
{
const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");

test("clicking + on an unselected project only treats 403 as removed when a different repo root exists", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const vm = await import("node:vm");
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { missingCwdFromBody } = await jiti.import("../lib/missing-cwd.ts");
  const { newSessionCwdIsGone, newSessionCwdOf } = await jiti.import("../lib/worktree-recovery.ts");

  const start = source.indexOf("const createSessionForCwd = (cwd: string | null) => {");
  const end = source.indexOf("\n  // Opt-in pre-1.1.3 layout:", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const code = stripTypeScriptTypes(source.slice(start, end));

  async function runCase({ cwd, projectRoot, status, body }) {
    const events = [];
    const context = vm.createContext({
      newSessionProbeRef: { current: 0 },
      selectedCwd: "/other-selected",
      removedCwd: null,
      worktreeState: null,
      projectFor: () => ({ root: projectRoot }),
      missingCwdFromBody,
      newSessionCwdOf,
      newSessionCwdIsGone,
      handleCustomPathClick: (mode) => events.push(["picker", mode]),
      setSelectedCwd: (next) => events.push(["select", next]),
      openSessionForCwd: (next) => events.push(["open", next]),
      fetch: async () => ({ status, json: async () => body }),
    });
    vm.runInContext(`${code}\nglobalThis.run = createSessionForCwd;`, context);
    context.run(cwd);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return events;
  }

  // Added folder with no sessions yet after server restart: 403 on its own root must still open a new chat.
  assert.deepEqual(
    await runCase({ cwd: "/added-empty", projectRoot: "/added-empty", status: 403, body: { error: "Access denied" } }),
    [["select", "/added-empty"], ["open", "/added-empty"]],
  );
  // Linked worktree returning 403 with a different repo root falls back to the repo root.
  assert.deepEqual(
    await runCase({ cwd: "/repo-worktrees/feat", projectRoot: "/repo", status: 403, body: { error: "Access denied" } }),
    [["select", "/repo"], ["open", "/repo"]],
  );
  // Definitely gone project root (typed cwd-missing) opens the directory picker.
  assert.deepEqual(
    await runCase({ cwd: "/gone-project", projectRoot: "/gone-project", status: 400, body: { reason: "cwd-missing", cwd: "/gone-project" } }),
    [["picker", "new-session"]],
  );
});
}
