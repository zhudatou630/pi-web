import assert from "node:assert/strict";
import { watchCloseRequest } from "../lib/close-watcher.ts";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";
import vm, { Script } from "node:vm";
import { newTerminalTab, restoreTerminalTabs } from "./terminal-tab-state.ts";

// === AppShell.chat-tabs.test.mjs ===
{
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const shellFile = ts.createSourceFile("AppShell.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const {
  openSessionInNewTab, openSessionPreview, openDraftInTabs, closeChatTab, closeChatTabs,
  switchSessionInPlace, promoteDraftToSession, mergeChatTabPanes,
} = await createJiti(import.meta.url).import("../lib/chat-tab-state.ts");

function shellCallback(name, scope) {
  const find = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(shellFile) === name) return node.initializer.arguments[0];
    if (name === "pruneBranches" && ts.isCallExpression(node)
      && node.expression.getText(shellFile) === "useEffect"
      && node.arguments[1]?.getText(shellFile) === "[openSessionLeaseIds]") return node.arguments[0];
    return ts.forEachChild(node, find);
  };
  const callback = find(shellFile);
  assert.ok(callback, `missing AppShell callback: ${name}`);
  const js = ts.transpileModule(`return (${callback.getText(shellFile)});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function("scope", `with(scope) { ${js} }`)(scope);
}

function branchCache() {
  const cache = new Map();
  const scope = {
    branchDataCacheRef: { current: cache }, previousBranchSessionIdsRef: { current: new Set() },
    activeSessionIdRef: { current: null }, refreshBranchControls() {},
  };
  const report = shellCallback("handleBranchDataChange", scope);
  return {
    cache,
    report: (id) => report(id, [{ id: `${id}-branch` }], `${id}-leaf`, () => {}),
    commit(chatTabs, selectedSession = null) {
      Object.assign(scope, { chatTabs, selectedSession });
      scope.openSessionLeaseIds = shellCallback("openSessionLeaseIds", scope)();
      shellCallback("pruneBranches", scope)();
    },
  };
}

const session = (id) => ({ id, name: id, cwd: "/repo" });

test("a split drag previews both surfaces and commits only once, for its own pointer", () => {
  const commits = [];
  const aria = {};
  const grid = { style: {}, getBoundingClientRect: () => ({ left: 100, width: 1000 }) };
  const header = { style: {} };
  const scope = {
    chatPanesContainerRef: { current: grid }, splitHeaderRef: { current: header },
    splitHandleRef: { current: { setAttribute: (key, value) => { aria[key] = value; } } },
    splitDragRef: { current: null }, getChatSplitRatioBounds: () => ({ min: 0.3, max: 0.7 }),
    setChatSplitRatio: (ratio) => commits.push(ratio),
  };
  scope.updateChatSplitRatio = shellCallback("updateChatSplitRatio", scope);
  const start = shellCallback("handleSplitResizeStart", scope);
  const move = shellCallback("handleSplitResizeMove", scope);
  const end = shellCallback("handleSplitResizeEnd", scope);
  start({ pointerId: 1, clientX: 500, button: 0, isPrimary: true, preventDefault() {}, currentTarget: { setPointerCapture() {} } });
  move({ pointerId: 1, clientX: 1100 });
  move({ pointerId: 2, clientX: 200 });
  end({ pointerId: 2 });
  assert.deepEqual(commits, []);
  assert.equal(grid.style.gridTemplateColumns, "70% 0 minmax(0, 1fr)");
  assert.equal(header.style.width, "70%");
  assert.equal(aria["aria-valuenow"], "70");
  end({ pointerId: 1 });
  end({ pointerId: 1 }); // lost capture follows pointerup/cancel
  assert.deepEqual(commits, [0.7]);
  assert.match(source, /onLostPointerCapture={handleSplitResizeEnd}/);
});

test("only visited pane keys survive in the mounted set until their window closes", () => {
  const mountedTabKeys = { current: new Set() };
  const mount = shellCallback("trackMountedTab", { mountedTabKeys });
  const closeA = mount({ dataset: { mountKey: "a" } });
  const closeB = mount({ dataset: { mountKey: "b" } });
  assert.deepEqual([...mountedTabKeys.current], ["a", "b"]);
  closeB();
  assert.deepEqual([...mountedTabKeys.current], ["a"]);
  closeA();
  assert.equal(mountedTabKeys.current.size, 0);
  assert.ok(source.includes("if (!isCurrent && !mountedTabKeys.current.has(mountKey)) return null;"));
});

test("branch cache evicts closed sessions across tab removal paths, retaining hidden and split tabs", () => {
  let tabs = openSessionInNewTab([], session("A")).tabs;
  tabs = openSessionPreview(tabs, session("B")).tabs;
  tabs = openSessionInNewTab(tabs, session("C"), "secondary").tabs;
  tabs = openSessionInNewTab(tabs, session("D"), "secondary").tabs;
  const cases = [
    ["single close", closeChatTab(tabs, "B", "A", "C").tabs],
    ["batch close", closeChatTabs(tabs, ["B", "D"], "A", "C").tabs],
    ["preview replacement", openSessionPreview(tabs, session("E")).tabs],
    ["delete selected session", closeChatTab(tabs, "A", "A", "C").tabs],
    ["in-place replacement", switchSessionInPlace(tabs, "C", session("E"), "secondary").tabs],
    ["split merge", mergeChatTabPanes(tabs, "C")],
  ];
  for (const [label, nextTabs] of cases) {
    const h = branchCache();
    h.commit(tabs);
    for (const tab of tabs) h.report(tab.session.id);
    const before = new Map(h.cache);
    // Selection alone must not keep a removed tab alive when other tabs remain.
    h.commit(nextTabs, session("A"));
    const retained = tabs.filter((tab) => nextTabs.some((next) => next.session?.id === tab.session.id));
    assert.deepEqual([...h.cache.keys()], retained.map((tab) => tab.session.id), label);
    for (const tab of retained) assert.equal(h.cache.get(tab.session.id), before.get(tab.session.id), label);
  }
});

test("early branch reports survive old-tab effects and draft promotion, then evict on last close", () => {
  const h = branchCache();
  const drafts = openDraftInTabs([], "/repo", "draft", "New session").tabs;
  h.commit(drafts);
  h.report("new"); // Child effect runs before the parent has promoted the draft in chatTabs.
  const early = h.cache.get("new");
  h.commit([...drafts], session("new"));
  h.commit([...drafts], session("new")); // Repeated stale snapshots must not sweep the new entry.
  assert.equal(h.cache.get("new"), early);
  const promoted = promoteDraftToSession(drafts, drafts[0].id, session("new")).tabs;
  h.commit(promoted, session("new"));
  assert.equal(h.cache.get("new"), early);
  h.commit(openDraftInTabs([], "/repo", "fallback").tabs);
  assert.equal(h.cache.size, 0, "closing the last session releases its branch closure");
  h.commit(promoted, session("new"));
  h.report("new");
  assert.notEqual(h.cache.get("new").onLeafChange, early.onLeafChange, "reopen uses the new ChatWindow callback");
});

test("tab-less selected session is retained only while actually rendered", () => {
  const h = branchCache();
  h.report("fallback");
  h.commit([], session("fallback"));
  const cached = h.cache.get("fallback");
  assert.ok(cached);
  h.commit(openSessionInNewTab([], session("fallback")).tabs, session("fallback"));
  assert.equal(h.cache.get("fallback"), cached);
  h.commit([]);
  assert.equal(h.cache.size, 0);
});
}

// === AppShell.explorer-refresh.test.mjs ===
{
const appShell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("chat file-change prop invokes the shared coalesced explorer refresh", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const file = ts.createSourceFile("AppShell.tsx", appShell, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function find(node, predicate) {
    if (predicate(node)) return node;
    return ts.forEachChild(node, (child) => find(child, predicate));
  }
  function evaluate(node, scope) {
    const js = ts.transpileModule(`return (${node.getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    return new Function(...Object.keys(scope), js)(...Object.values(scope));
  }
  const declaration = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === "requestExplorerRefresh");
  const interval = find(file, (node) => ts.isVariableDeclaration(node) && node.name.getText(file) === "EXPLORER_REFRESH_MS");
  let refreshKey = 0;
  const requestExplorerRefresh = evaluate(declaration.initializer.arguments[0], {
    explorerRefreshTimerRef: { current: null }, setTimeout,
    EXPLORER_REFRESH_MS: evaluate(interval.initializer, {}),
    setExplorerRefreshKey: (update) => { refreshKey = update(refreshKey); },
  });
  const chat = find(file, (node) => ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === "ChatWindow");
  const prop = chat.attributes.properties.find((node) => ts.isJsxAttribute(node) && node.name.getText(file) === "onFilesChanged");
  assert.ok(prop, "all chat panes need the file-change prop");
  const onFilesChanged = evaluate(prop.initializer.expression, { requestExplorerRefresh });
  assert.equal(onFilesChanged, requestExplorerRefresh);
  onFilesChanged(); onFilesChanged(); requestExplorerRefresh();
  assert.equal(refreshKey, 0);
  t.mock.timers.tick(1000);
  assert.equal(refreshKey, 1);
  onFilesChanged();
  t.mock.timers.tick(1000);
  assert.equal(refreshKey, 2);
});
}

// === AppShell.file-tabs.test.mjs ===
{
const { panelChangesScope, panelDockFor, panelViewCwd, panelDockToggleWidth, panelWorktreeFetchCwd, panelWorktreeInfo } = await createJiti(import.meta.url).import("../lib/panel-dock.ts");

const { sortFileTreeSiblings } = await createJiti(import.meta.url).import("../lib/file-tree-sort.ts");

test("file tree sorts each sibling group naturally with directories first in both directions", () => {
  const entries = [
    { name: "file10", isDir: false }, { name: "dir10", isDir: true },
    { name: "file2", isDir: false }, { name: "dir2", isDir: true },
  ];
  assert.deepEqual(sortFileTreeSiblings(entries, false).map(({ name }) => name), ["dir2", "dir10", "file2", "file10"]);
  assert.deepEqual(sortFileTreeSiblings(entries, true).map(({ name }) => name), ["dir10", "dir2", "file10", "file2"]);
  assert.equal(entries[0].name, "file10");
});

test("an open file docks the project tree, a diff the changes list; none for other tabs or phones", () => {
  assert.deepEqual(panelDockFor({ filePath: "/a/x.ts", cwd: "/a" }, "/a", false), { view: "files", cwd: "/a" });
  // Decided by how the tab was opened: a diff tab switched to Source keeps the changes list.
  assert.deepEqual(panelDockFor({ filePath: "/a/x.ts", cwd: "/a", initialDisplayMode: "diff" }, "/a", false), { view: "changes", cwd: "/a" });
  assert.equal(panelDockFor({ filePath: "/a/x.ts", cwd: "/a" }, "/a", true), null);
  assert.equal(panelDockFor({ cwd: "/a" }, "/a", false), null); // terminal / browser tab
  assert.equal(panelDockFor(null, "/a", false), null);
  // A tab without a cwd of its own uses the session's; with neither there is nothing to show.
  assert.deepEqual(panelDockFor({ filePath: "/a/x.ts" }, "/b", false), { view: "files", cwd: "/b" });
  assert.equal(panelDockFor({ filePath: "/a/x.ts" }, null, false), null);
});

test("a docked column follows its file tab's project; full-size views follow the session's", () => {
  // Projects A and B both have README.md. Tabs are window-wide: A's tab stays while a B session is active.
  const tabA = { filePath: "/work/a/README.md", cwd: "/work/a", initialDisplayMode: "diff" };
  const dock = panelDockFor(tabA, "/work/b", false);
  // Beside A's diff: A's changes (status request and the diffs it opens), never B's same-named file.
  assert.equal(panelViewCwd("changes", dock, "/work/b"), "/work/a");
  // The Files instance is not the docked one here: full size it shows the session's project.
  assert.equal(panelViewCwd("files", dock, "/work/b"), "/work/b");
  const treeDock = panelDockFor({ ...tabA, initialDisplayMode: undefined }, "/work/b", false);
  assert.equal(panelViewCwd("files", treeDock, "/work/b"), "/work/a");
  // Collapsed column or no file tab: both views are the session's.
  assert.equal(panelViewCwd("changes", null, "/work/b"), "/work/b");
  assert.equal(panelViewCwd("files", null, "/work/b"), "/work/b");
});

test("a column docked for project A beside a B session shows A's uncommitted changes and A's worktrees", () => {
  // B's last turn wrote these; Review left the full-size view on the turn scope.
  const turn = { cwd: "/work/b", files: ["/work/b/src/x.ts"] };
  const dock = panelDockFor({ filePath: "/work/a/README.md", cwd: "/work/a", initialDisplayMode: "diff" }, "/work/b", false);
  const changesCwd = panelViewCwd("changes", dock, "/work/b");
  // No turn of A's session here: A's uncommitted list, and no turn scope to offer.
  assert.deepEqual(panelChangesScope(changesCwd, turn, "turn"), { scope: "uncommitted", turnFiles: null });
  // Full size (same project) the remembered scope and the turn's files stay.
  assert.deepEqual(panelChangesScope("/work/b", turn, "turn"), { scope: "turn", turnFiles: turn.files });

  // The sidebar holds B's worktrees; the column needs A's, fetched for it.
  const sidebar = { forCwd: "/work/b", currentWorktreePath: "/work/b", worktrees: [] };
  const fetchedA = { forCwd: "/work/a", epoch: 0, currentWorktreePath: "/work/a", worktrees: [{ path: "/work/a", branch: "main", isMain: true }, { path: "/work/a-wt", branch: "x", isMain: false }] };
  const filesCwd = panelViewCwd("files", panelDockFor({ filePath: "/work/a/README.md", cwd: "/work/a" }, "/work/b", false), "/work/b");
  assert.equal(panelWorktreeInfo(filesCwd, [sidebar, null]), null); // not in hand: fetch A's
  assert.equal(panelWorktreeInfo(filesCwd, [sidebar, fetchedA]), fetchedA);
  assert.equal(panelWorktreeInfo("/work/b", [sidebar, fetchedA]), sidebar);
});

test("the sidebar browsing A while the focused chat is B: A's docked diff lists A's changes, not B's turn", () => {
  // Chat tabs open: browsing A in the sidebar keeps the B chat, so the panel's cwd is A and the
  // turn (from the B chat) is still B's.
  const panelCwd = "/work/a";
  const turn = { cwd: "/work/b", files: ["/work/b/src/x.ts"] };
  const dock = panelDockFor({ filePath: "/work/a/README.md", cwd: "/work/a", initialDisplayMode: "diff" }, panelCwd, false);
  const changesCwd = panelViewCwd("changes", dock, panelCwd);
  assert.equal(changesCwd, "/work/a");
  // Not filtered to B's turn (which would empty A's list), and no menu that could write the scope.
  assert.deepEqual(panelChangesScope(changesCwd, turn, "turn"), { scope: "uncommitted", turnFiles: null });
  // The full-size view at A is the same: B's turn is not A's.
  assert.deepEqual(panelChangesScope(panelCwd, turn, "turn"), { scope: "uncommitted", turnFiles: null });
  // A chat at A (its own turn, even an empty one) offers the turn scope there.
  assert.deepEqual(panelChangesScope("/work/a", { cwd: "/work/a", files: [] }, "turn"), { scope: "turn", turnFiles: [] });
  // No chat focused yet: no turn anywhere.
  assert.deepEqual(panelChangesScope("/work/a", { cwd: null, files: [] }, "turn"), { scope: "uncommitted", turnFiles: null });
});

test("another project's worktrees: only a success is kept, until worktrees change or a manual refresh", () => {
  const sidebar = { forCwd: "/work/b" };
  // The sidebar's own cwd is never fetched here.
  assert.equal(panelWorktreeFetchCwd("/work/b", sidebar, null, 0), null);
  // Nothing in hand (first show, or the last request failed and cached nothing): ask.
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, null, 0), "/work/a");
  // A success for A in this epoch: no request on the next show.
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, { forCwd: "/work/a", epoch: 0 }, 0), null);
  // A worktree created/removed in the app or a manual refresh bumps the epoch: ask again.
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, { forCwd: "/work/a", epoch: 0 }, 1), "/work/a");
  // Another project's answer is not A's.
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, { forCwd: "/work/c", epoch: 1 }, 1), "/work/a");
});

test("showing the column on a narrow panel widens it by the column; hiding gives the width back", () => {
  assert.deepEqual(panelDockToggleWidth(true, 500, null, 600, 220), { width: 720, widenedFrom: 500 });
  assert.deepEqual(panelDockToggleWidth(false, 720, 500, 600, 220), { width: 500, widenedFrom: null });
  // Wide enough already: no resize, and hiding then keeps the user's width.
  assert.deepEqual(panelDockToggleWidth(true, 700, null, 600, 220), { width: null, widenedFrom: null });
  assert.deepEqual(panelDockToggleWidth(false, 700, null, 600, 220), { width: null, widenedFrom: null });
  // Resized by hand while widened: hiding keeps the user's width.
  assert.deepEqual(panelDockToggleWidth(false, 800, 500, 600, 220), { width: null, widenedFrom: null });
});
}

// === AppShell.mobile-toolbar.test.mjs ===
{
test("Android Back closes the phone drawer and the full-screen file panel first, without history entries", () => {
  const watchers = [];
  class CloseWatcher { constructor() { this.onclose = null; this.destroyed = false; watchers.push(this); } destroy() { this.destroyed = true; } }
  let closed = 0;
  const stop = watchCloseRequest(() => { closed++; }, { CloseWatcher });
  watchers[0].onclose();
  assert.equal(closed, 1);
  stop();
  assert.equal(watchers[0].destroyed, true);
  // Browsers without CloseWatcher keep Back as navigation.
  assert.doesNotThrow(() => watchCloseRequest(() => {}, {})());
});
}

// === AppShell.session-fork.test.mjs ===
{
const { openSessionInNewTab, pinSessionTab, chatTabPane } = await createJiti(import.meta.url).import("../lib/chat-tab-state.ts");
const shellText = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const source = ts.createSourceFile("AppShell.tsx", shellText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "AppShell");
const names = ["handleSessionForked", "handleSidebarFork", "handleForkSession"];
const declarations = names.map((name) => {
  const declaration = component.body.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((node) => node.name.getText(source) === name);
  assert.ok(declaration?.initializer, `Missing callback: ${name}`);
  return `const ${declaration.getText(source)};`;
});
const callbacks = new Script(ts.transpileModule(`(() => { ${declarations.join("\n")} return { ${names.join(", ")} }; })()`, {
  compilerOptions: { target: ts.ScriptTarget.ES2020 },
}).outputText);

function setup(selectedId = "source") {
  const events = [];
  const session = { id: "source", name: "Plan", cwd: "/fixture" };
  const forked = { ...session, id: "copy", name: "Fork: Plan · abcd", parentSessionId: "source" };
  const chatTabsRef = { current: openSessionInNewTab([], session).tabs };
  let resolveFetch;
  const response = new Promise((resolve) => { resolveFetch = resolve; });
  const bindings = {
    useCallback: (callback) => callback,
    selectedSession: session, chatTabsRef, isSplitActiveRef: { current: false },
    activeSessionIdRef: { current: selectedId }, activeNewSessionDraftKeyRef: { current: null },
    forkInFlightRef: { current: false }, branchActiveLeafId: "viewed-leaf",
    openSessionInNewTab, pinSessionTab, chatTabPane,
    getForkSessionName: () => forked.name,
    translate: (key, params) => params?.error ?? (key === "session.forkNamePrefix" ? "Fork: " : key),
    setChatTabs: (update) => { chatTabsRef.current = update(chatTabsRef.current); },
    router: { replace: (url) => events.push(["navigate", url]) },
    fetch: () => { events.push(["request"]); return response; },
    sendAgentCommand: () => { events.push(["rpc"]); return response; },
    confirm: (message) => { events.push(["error", message]); },
  };
  for (const name of ["setRefreshKey", "setSessionKey", "setNewSessionCwd", "setSelectedSession", "setSplitChatTabId", "setActiveChatTabId", "setActiveChatPane", "setSessionForking", "setHistoryExportError", "setHistoryMenuOpen"]) {
    bindings[name] = (value) => events.push([name, value]);
  }
  return {
    events, bindings, forked,
    ...callbacks.runInNewContext(bindings),
    succeed: () => resolveFetch({ ok: true, json: async () => ({ sessionId: "copy", session: forked }) }),
    fail: () => resolveFetch({ ok: false, json: async () => ({ error: "Nothing to fork" }) }),
  };
}

test("sidebar fork prevents duplicate submissions and never steals focus after navigation", async () => {
  const s = setup();
  const pending = s.handleSidebarFork(s.bindings.selectedSession);
  await s.handleSidebarFork(s.bindings.selectedSession);
  await s.handleForkSession(); // Both menus share the submission guard.
  assert.equal(s.events.filter(([name]) => name === "request").length, 1);
  assert.equal(s.events.filter(([name]) => name === "rpc").length, 0);
  s.bindings.activeSessionIdRef.current = "other";
  s.succeed();
  await pending;
  assert.ok(s.events.some(([name]) => name === "setRefreshKey"));
  assert.equal(s.events.some(([name]) => name === "navigate" || name === "setSelectedSession"), false);
  assert.deepEqual(Array.from(s.bindings.chatTabsRef.current, (tab) => tab.id), ["source", "copy"]);
  assert.equal(s.bindings.forkInFlightRef.current, false);
});

test("forking an unselected sidebar row opens the named copy if the user stayed put", async () => {
  const s = setup("other");
  const pending = s.handleSidebarFork(s.bindings.selectedSession);
  s.succeed();
  await pending;
  assert.equal(s.events.find(([name]) => name === "setSelectedSession")[1].name, s.forked.name);
  assert.ok(s.events.some(([name, value]) => name === "navigate" && value === "?session=copy"));
  assert.equal(s.bindings.chatTabsRef.current[0].id, "source");
});

test("sidebar refusal is visible and releases the guard", async () => {
  const s = setup();
  const pending = s.handleSidebarFork(s.bindings.selectedSession);
  s.fail();
  await pending;
  assert.ok(s.events.some(([name, value]) => name === "error" && value === "Nothing to fork"));
  assert.equal(s.bindings.forkInFlightRef.current, false);
  assert.equal(s.bindings.chatTabsRef.current.length, 1);
});
}

// === AppShell.session-opening.test.mjs ===
{
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const tabState = await jiti.import("../lib/chat-tab-state.ts");
const source = ts.createSourceFile("AppShell.tsx", await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(node, predicate) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}
function execute(node, scope) {
  return new Script(ts.transpileModule(`(${node.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText).runInNewContext(scope);
}
function callback(name, scope) {
  const declaration = find(source, (node) => ts.isVariableDeclaration(node) && node.name.getText(source) === name);
  assert.ok(declaration, name);
  return execute(declaration.initializer.arguments[0], scope);
}
function boundAction(component, prop, scope) {
  const element = find(source, (node) => (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === component);
  const attribute = element.attributes.properties.find((attr) => ts.isJsxAttribute(attr) && attr.name.getText(source) === prop);
  return execute(attribute.initializer.expression, scope);
}

for (const [component, prop, split] of [
  ["SessionSidebar", "onOpenSessionInNewTab"],
  ["AgentSessionPanel", "onOpenInNewTab"],
].flatMap(([component, prop]) => [false, true].map((split) => [component, prop, split]))) {
  test(`${component}.${prop} pins through full selection cleanup (${split ? "desktop split" : "mobile"})`, () => {
    const session = { id: "target", name: "Target", cwd: "/new-project", projectKey: "/new-project" };
    const primary = { id: "primary", cwd: "/old-project", projectKey: "/old-project" };
    let tabs = tabState.openSessionInNewTab([], primary).tabs;
    tabs = tabState.openSessionPreview(tabs, session, split ? "secondary" : "primary").tabs;
    const result = {};
    const scope = {
      ...tabState,
      selectedSession: primary, activeCwd: "/old-project", newSessionCwd: null,
      activeFileTabId: "file:/old-project/code.ts", isMobile: !split,
      activeNewSessionDraftKeyRef: { current: null }, activeProjectKeyRef: { current: "/old-project" },
      chatTabsRef: { current: tabs }, isSplitActiveRef: { current: split }, activeChatPaneRef: { current: "primary" },
      branchLeafChangeFnRef: { current: null }, suppressCwdBumpRef: { current: false },
      workspaceKeyOf: (session) => session.cwd,
      setChatTabs(update) { scope.chatTabsRef.current = update(scope.chatTabsRef.current); },
      router: { replace(url) { result.url = url; } },
      syncSessionMetadata(id) { result.metadata = id; },
      rekeyDraft() { assert.fail("historical session selection must not rekey a draft"); },
    };
    for (const setter of ["SearchTarget", "FileTabs", "ActiveFileTabId", "RightPanelOpen", "ActiveTopPanel", "NewSessionCwd", "SelectedSession", "ActiveChatTabId", "SplitChatTabId", "ActiveChatPane", "SessionKey", "BranchTree", "BranchActiveLeafId", "SystemPrompt", "SystemTools", "SystemInfoLoading", "SidebarOpen", "MainView"]) {
      scope[`set${setter}`] = (value) => { result[setter] = value; };
    }
    scope.handleSelectSession = callback("handleSelectSession", scope);
    scope.handlePinSession = callback("handlePinSession", scope);
    boundAction(component, prop, scope)(session);

    assert.deepEqual(scope.chatTabsRef.current.map((tab) => tab.id), ["primary", "target"]);
    assert.equal(scope.chatTabsRef.current[1].preview, false);
    assert.equal(scope.chatTabsRef.current[1].pane, split ? "secondary" : "primary");
    assert.equal(result.ActiveChatTabId, split ? undefined : "target", "do not change the other group's selection");
    assert.equal(result.SplitChatTabId, split ? "target" : undefined);
    assert.equal(result.ActiveChatPane, split ? "secondary" : "primary");
    assert.equal(result.SelectedSession, session);
    assert.equal(result.SearchTarget, null);
    assert.equal(result.FileTabs, undefined);
    assert.equal(result.ActiveFileTabId, undefined);
    assert.equal(result.RightPanelOpen, undefined);
    assert.equal(result.SidebarOpen, split ? undefined : false);
    assert.equal(result.metadata, "target");
    assert.equal(result.url, "?session=target");
    assert.equal(result.MainView, "chat", "opening a session leaves the Routines view");
  });
}

function catalogEffect(deps, scope) {
  const effect = find(source, (node) => ts.isCallExpression(node) && node.expression.getText(source) === "useEffect"
    && node.arguments[1]?.getText(source) === deps);
  assert.ok(effect, `missing catalog effect: ${deps}`);
  return execute(effect.arguments[0], scope);
}

test("switching tabs uses the existing catalog for the selected row only", () => {
  const row = { id: "fork", name: "Fork title", projectKey: "/repo" };
  let selected = { id: row.id, transient: true };
  const select = catalogEffect("[selectedSessionId, sessionCatalog]", {
    ...tabState, sessionCatalog: [row], selectedSessionId: row.id, Map: undefined,
    setSelectedSession(update) { selected = update(selected); },
    // No setChatTabs: switching focus must not synchronize background tabs.
  });
  select();
  assert.deepEqual(selected, { ...row, transient: false });
  const other = { id: "other" };
  selected = other;
  select();
  assert.equal(selected, other, "a pending merge must not change the new selection");
});

test("a sidebar catalog change hydrates open tabs without moving focus", () => {
  const created = { id: "created", cwd: "/repo/worktree", transient: true };
  const fork = { ...created, id: "fork", name: "Source title", projectKey: "/known-root" };
  const missing = { ...created, id: "not-listed" };
  let tabs = tabState.openSessionInNewTab([], created).tabs;
  tabs = tabState.openSessionInNewTab(tabs, fork, "secondary").tabs;
  tabs = tabState.openSessionInNewTab(tabs, missing).tabs;
  tabs = tabState.openSessionInNewTab(tabs, { ...created, id: "cwd-only" }).tabs;
  const missingTab = tabs[2];
  const sessionCatalog = [
    { id: created.id, cwd: created.cwd, firstMessage: "First prompt", projectKey: "/repo" },
    { id: fork.id, cwd: fork.cwd, name: "Fork title", relation: { kind: "side", parentSessionId: created.id } },
    { id: "cwd-only", cwd: "/new-cwd" },
  ];
  const refresh = catalogEffect("[sessionCatalog]", {
    ...tabState, sessionCatalog,
    setChatTabs(update) { tabs = update(tabs); },
  });
  refresh();
  assert.deepEqual(tabs.slice(0, 2).map((t) => [t.title, t.session.projectKey, t.session.transient]), [
    ["First prompt", "/repo", false], ["Fork title", "/known-root", false],
  ]);
  assert.deepEqual(tabs.map((t) => t.projectKey), ["/repo", "/known-root", missing.cwd, "/new-cwd"]);
  assert.equal(tabs[1].pane, "secondary");
  assert.equal(tabs[1].session.relation, sessionCatalog[1].relation);
  assert.equal(tabs[2], missingTab);
  const hydrated = tabs;
  refresh();
  assert.equal(tabs, hydrated);
});

function familySwitchScope(tabs, primary, result) {
  const scope = {
    ...tabState,
    selectedSession: primary, activeCwd: "/repo", newSessionCwd: null,
    activeFileTabId: null, isMobile: false,
    activeNewSessionDraftKeyRef: { current: null }, activeProjectKeyRef: { current: "/repo" },
    chatTabsRef: { current: tabs }, isSplitActiveRef: { current: false }, activeChatPaneRef: { current: "primary" },
    activeChatTabIdRef: { current: "primary" }, splitChatTabIdRef: { current: null },
    branchLeafChangeFnRef: { current: null }, suppressCwdBumpRef: { current: false },
    activeSessionIdRef: { current: primary.id },
    handleSessionForked(...args) { result.besideArgs = args; },
    closeTopPanel(restoreFocus) { result.closedTopPanel = restoreFocus; },
    workspaceKeyOf: (item) => item.projectKey ?? item.cwd,
    setChatTabs(update) { scope.chatTabsRef.current = update(scope.chatTabsRef.current); },
    router: { replace(url) { result.url = url; } },
    syncSessionMetadata(id) { result.metadata = id; },
    rekeyDraft() { assert.fail("family switch must not rekey a draft"); },
  };
  for (const setter of ["SearchTarget", "FileTabs", "ActiveFileTabId", "RightPanelOpen", "ActiveTopPanel", "NewSessionCwd", "SelectedSession", "ActiveChatTabId", "SplitChatTabId", "ActiveChatPane", "SessionKey", "BranchTree", "BranchActiveLeafId", "SystemPrompt", "SystemTools", "SystemInfoLoading", "SidebarOpen", "MainView"]) {
    scope[`set${setter}`] = (value) => { result[setter] = value; };
  }
  scope.handleSelectSession = callback("handleSelectSession", scope);
  scope.handleSwitchFamilySession = callback("handleSwitchFamilySession", scope);
  scope.handleSelectFamilySession = callback("handleSelectFamilySession", scope);
  return scope;
}

test("AgentSessionPanel.onSelectSession opens a side chat beside the current chat, or focuses its open tab", () => {
  const side = { id: "side", name: "Side: why", cwd: "/repo", projectKey: "/repo", relation: { kind: "side", parentSessionId: "primary" } };
  const primary = { id: "primary", name: "Main", cwd: "/repo", projectKey: "/repo" };
  const result = {};
  const scope = familySwitchScope(tabState.openSessionInNewTab([], primary).tabs, primary, result);
  boundAction("AgentSessionPanel", "onSelectSession", scope)(side);
  assert.deepEqual(result.besideArgs, ["side", "primary", side, "primary", true]);
  assert.equal(result.closedTopPanel, true, "a pick closes the panel and returns focus to its trigger");
  assert.deepEqual(scope.chatTabsRef.current.map((tab) => tab.id), ["primary"], "the main chat keeps its tab");

  const open = {};
  const openScope = familySwitchScope(tabState.openSessionInNewTab(tabState.openSessionInNewTab([], primary).tabs, side).tabs, primary, open);
  boundAction("AgentSessionPanel", "onSelectSession", openScope)(side);
  assert.equal(open.besideArgs, undefined);
  assert.equal(open.ActiveChatTabId, "side");
});

test("AgentSessionPanel.onSelectSession replaces the current tab in place", () => {
  const session = { id: "child", name: "Child", cwd: "/repo", projectKey: "/repo" };
  const primary = { id: "primary", name: "Main", cwd: "/repo", projectKey: "/repo" };
  const tabs = tabState.openSessionInNewTab([], primary).tabs;
  const result = {};
  const scope = familySwitchScope(tabs, primary, result);
  boundAction("AgentSessionPanel", "onSelectSession", scope)(session);

  assert.deepEqual(scope.chatTabsRef.current.map((tab) => tab.id), ["child"]);
  assert.equal(scope.chatTabsRef.current[0].title, "Child");
  assert.equal(result.closedTopPanel, true);
  assert.equal(scope.chatTabsRef.current[0].preview, undefined);
  assert.equal(result.ActiveChatTabId, "child");
  assert.equal(result.SelectedSession, session);
  assert.equal(result.FileTabs, undefined);
  assert.equal(result.metadata, "child");
  assert.equal(result.url, "?session=child");
});

test("AgentSessionPanel.onSelectSession focuses an already-open tab without pinning it", () => {
  const session = { id: "child", name: "Child", cwd: "/repo", projectKey: "/repo" };
  const primary = { id: "primary", name: "Main", cwd: "/repo", projectKey: "/repo" };
  let tabs = tabState.openSessionInNewTab([], primary).tabs;
  tabs = tabState.openSessionPreview(tabs, session).tabs;
  const result = {};
  const scope = familySwitchScope(tabs, primary, result);
  boundAction("AgentSessionPanel", "onSelectSession", scope)(session);

  assert.deepEqual(scope.chatTabsRef.current.map((tab) => tab.id), ["primary", "child"]);
  assert.equal(scope.chatTabsRef.current[1].preview, true);
  assert.equal(result.ActiveChatTabId, "child");
  assert.equal(result.SelectedSession, session);
});

test("does not close the file reader while a session identity is still unresolved", () => {
  const session = { id: "target", name: "Target", cwd: "/repo/subdir", projectKey: "/repo" };
  const primary = { id: "primary", cwd: "/repo/subdir", transient: true };
  const result = {};
  const tabs = tabState.openSessionInNewTab([], primary).tabs;
  const scope = {
    ...tabState,
    selectedSession: primary,
    activeCwd: "/repo/subdir",
    newSessionCwd: null,
    activeFileTabId: "file:/repo/README.md",
    isMobile: false,
    activeNewSessionDraftKeyRef: { current: null },
    activeProjectKeyRef: { current: null },
    chatTabsRef: { current: tabs },
    isSplitActiveRef: { current: false },
    activeChatPaneRef: { current: "primary" },
    branchLeafChangeFnRef: { current: null },
    suppressCwdBumpRef: { current: false },
    workspaceKeyOf: (item) => item.projectKey ?? item.projectRoot ?? item.cwd,
    setChatTabs(update) { scope.chatTabsRef.current = update(scope.chatTabsRef.current); },
    router: { replace(url) { result.url = url; } },
    syncSessionMetadata() {},
    rekeyDraft() { assert.fail("historical session selection must not rekey a draft"); },
  };
  for (const setter of ["SearchTarget", "FileTabs", "ActiveFileTabId", "RightPanelOpen", "ActiveTopPanel", "NewSessionCwd", "SelectedSession", "ActiveChatTabId", "SplitChatTabId", "ActiveChatPane", "SessionKey", "BranchTree", "BranchActiveLeafId", "SystemPrompt", "SystemTools", "SystemInfoLoading", "SidebarOpen", "MainView"]) {
    scope[`set${setter}`] = (value) => { result[setter] = value; };
  }
  scope.handleSelectSession = callback("handleSelectSession", scope);
  scope.handlePinSession = callback("handlePinSession", scope);
  scope.handlePinSession(session);

  assert.equal(result.FileTabs, undefined);
  assert.equal(result.ActiveFileTabId, undefined);
  assert.equal(result.RightPanelOpen, undefined);
  assert.equal(scope.activeProjectKeyRef.current, "/repo");
});

test("uses the focused session project instead of the sidebar project in split view", () => {
  const session = { id: "target", name: "Target", cwd: "/repo/secondary", projectKey: "/repo/secondary" };
  const primary = { id: "primary", cwd: "/repo/secondary", projectKey: "/repo/secondary" };
  const result = {};
  const tabs = tabState.openSessionInNewTab([], primary).tabs;
  const scope = {
    ...tabState,
    selectedSession: primary,
    activeCwd: "/repo/primary",
    newSessionCwd: null,
    activeFileTabId: "file:/repo/secondary/README.md",
    isMobile: false,
    activeNewSessionDraftKeyRef: { current: null },
    activeProjectKeyRef: { current: "/repo/primary" },
    chatTabsRef: { current: tabs },
    isSplitActiveRef: { current: true },
    activeChatPaneRef: { current: "secondary" },
    branchLeafChangeFnRef: { current: null },
    suppressCwdBumpRef: { current: false },
    workspaceKeyOf: (item) => item.projectKey ?? item.projectRoot ?? item.cwd,
    setChatTabs(update) { scope.chatTabsRef.current = update(scope.chatTabsRef.current); },
    router: { replace(url) { result.url = url; } },
    syncSessionMetadata() {},
    rekeyDraft() { assert.fail("historical session selection must not rekey a draft"); },
  };
  for (const setter of ["SearchTarget", "FileTabs", "ActiveFileTabId", "RightPanelOpen", "ActiveTopPanel", "NewSessionCwd", "SelectedSession", "ActiveChatTabId", "SplitChatTabId", "ActiveChatPane", "SessionKey", "BranchTree", "BranchActiveLeafId", "SystemPrompt", "SystemTools", "SystemInfoLoading", "SidebarOpen", "MainView"]) {
    scope[`set${setter}`] = (value) => { result[setter] = value; };
  }
  scope.handleSelectSession = callback("handleSelectSession", scope);
  scope.handlePinSession = callback("handlePinSession", scope);
  scope.handlePinSession(session);

  assert.equal(result.FileTabs, undefined);
  assert.equal(result.RightPanelOpen, undefined);
  assert.equal(scope.activeProjectKeyRef.current, "/repo/secondary");
});
}

// === AppShell.sidebar-breakpoint.test.mjs ===
{
const sourceText = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const source = ts.createSourceFile("AppShell.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function find(predicate, node = source) {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(predicate, child));
}
const breakpoint = find((node) => ts.isCallExpression(node) && node.expression.getText(source) === "useEffect"
  && node.arguments[0]?.getText(source).includes("setSidebarOpen(isMobile ? false : desktopSidebarOpenRef.current)"));
const toggle = find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "handleSidebarToggle");
const compile = (callback) => new Script(ts.transpileModule(`(${callback.getText(source)})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText);

test("mobile drawer actions preserve both open and collapsed desktop sidebar preferences", () => {
  assert.match(sourceText, /desktopSidebarOpenRef = useRef\(true\)/);
  for (const initialOpen of [true, false]) {
    let sidebarOpen = initialOpen;
    const context = {
      isMobile: false,
      desktopSidebarOpenRef: { current: initialOpen },
      setSidebarOpen(value) { sidebarOpen = typeof value === "function" ? value(sidebarOpen) : value; },
      setActiveTopPanel() {},
    };
    const resize = () => compile(breakpoint.arguments[0]).runInNewContext(context)();
    const toggleSidebar = () => compile(toggle.initializer.arguments[0]).runInNewContext(context)();
    context.isMobile = true;
    resize();
    assert.equal(sidebarOpen, false);
    toggleSidebar();
    assert.equal(sidebarOpen, true);
    context.setSidebarOpen(false); // select a chat / dismiss mobile drawer
    assert.equal(context.desktopSidebarOpenRef.current, initialOpen);
    context.isMobile = false;
    resize();
    assert.equal(sidebarOpen, initialOpen);
    toggleSidebar();
    assert.equal(context.desktopSidebarOpenRef.current, !initialOpen);
    context.isMobile = true;
    resize();
    context.isMobile = false;
    resize();
    assert.equal(sidebarOpen, !initialOpen);
  }
});
}

// === AppShell.stale-cwd.test.mjs ===
{
const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url);
const { withoutCwdParameter } = await jiti.import("../lib/initial-navigation.ts");
const { missingCwdFromBody } = await jiti.import("../lib/missing-cwd.ts");
const helper = source.slice(source.indexOf("function forgetRequestedCwd("), source.indexOf("\nexport function AppShell()"));
const compile = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

function setup(search, bindings = {}) {
  const replaced = [];
  const context = vm.createContext({
    window: { location: { pathname: "/pi/", search } },
    router: { replace: (url, options) => replaced.push({ url, scroll: options.scroll }) },
    withoutCwdParameter,
    ...bindings,
  });
  vm.runInContext(compile(helper), context);
  return { context, replaced };
}

test("forgetRequestedCwd drops only cwd and avoids replacing an unchanged URL", () => {
  for (const [search, expected] of [
    ["?cwd=%2Ftmp%2Fgone&sidebar=collapsed&cwd=other&theme=dark", "/pi/?sidebar=collapsed&theme=dark"],
    ["?cwd=%2Ftmp%2Fgone", "/pi/"],
    ["?sidebar=collapsed&theme=light%20blue", null],
    ["", null],
  ]) {
    const { context, replaced } = setup(search);
    vm.runInContext("forgetRequestedCwd(router)", context);
    assert.deepEqual(replaced, expected ? [{ url: expected, scroll: false }] : []);
  }
});

test("validation forgets only a typed missing folder, and ignores aborted requests", async () => {
  const fetchStart = source.indexOf('fetch("/api/cwd/validate"');
  const effect = source.slice(source.lastIndexOf("useEffect(", fetchStart), source.indexOf("\n  }, [", fetchStart) + 4);
  assert.match(effect, /missing = missingCwdFromBody\(data\) !== null;/);
  assert.match(effect, /if \(missing\) forgetRequestedCwd\(router\);/);
  const run = compile(`${effect});`);
  const missing = { status: 400, body: { reason: "cwd-missing", cwd: "/gone", error: "Directory does not exist" } };
  for (const [response, abort, forgets] of [
    [missing, false, true],
    [missing, true, false],
    [{ status: 400, body: { error: "EACCES", cwd: "/gone" } }, false, false],
    [{ status: 500, body: { error: "Internal error" } }, false, false],
    [null, false, false],
  ]) {
    const statuses = [];
    const { context, replaced } = setup("?cwd=/gone&theme=dark", {
      initialNavigation: { requestedCwd: "/gone" },
      requestedCwdDismissed: false,
      missingCwdFromBody,
      AbortController,
      setInitialCwdError: () => {},
      setInitialCwdStatus: (status) => statuses.push(status),
      useEffect: (callback) => { const cleanup = callback(); if (abort) cleanup(); },
      fetch: async () => {
        if (!response) throw new Error("network error");
        return { ok: false, status: response.status, json: async () => response.body };
      },
    });
    vm.runInContext(run, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(statuses, abort ? ["validating"] : ["validating", "error"]);
    assert.deepEqual(replaced, forgets ? [{ url: "/pi/?theme=dark", scroll: false }] : []);
  }
});

test("the recovery button dismisses the request and opens a fresh draft when the sidebar adopts a project", async () => {
  const { openDraftInTabs } = await jiti.import("../lib/chat-tab-state.ts");
  const openRecoveryComposerRef = { current: false };
  const updates = [];
  const { context, replaced } = setup("?cwd=/gone&theme=dark", {
    activeCwd: null,
    sessionCatalog: [{ id: "s1", cwd: "/project" }],
    projectPaths: ["/project"],
    setRecoveryPickerOpen: () => { throw new Error("unexpected picker"); },
    setRecoveryPickerError: () => {},
    handleNewSession: () => { throw new Error("unexpected direct new session"); },
    openRecoveryComposerRef,
    setRequestedCwdDismissed: (dismissed) => updates.push(dismissed),
    setInitialCwdError: (error) => updates.push(error),
    setInitialCwdStatus: (status) => updates.push(status),
    crypto: { randomUUID: () => "fresh" },
    cwd: "/project",
    setNewSessionDraftId: (id) => updates.push(id),
    setNewSessionCwd: (cwd) => updates.push(cwd),
    openDraftInTabs,
    setChatTabs: (update) => updates.push(update([])[0].newSessionDraftKey),
    setActiveChatTabId: (id) => updates.push(id),
    translate: (key) => key,
  });
  const button = source.slice(source.indexOf('initialCwdStatus === "error" ? ('), source.indexOf('translate("workspace.startNewSession")'));
  const click = button.match(/onClick=\{(\(\) => \{[\s\S]*?\n\s*\})\}/);
  assert.ok(click, "recovery button has a click handler");
  vm.runInContext(`(${click[1]})()`, context);
  assert.deepEqual(updates, [true, null, "idle"]);
  assert.deepEqual(replaced, [{ url: "/pi/?theme=dark", scroll: false }]);
  assert.match(source, /skipInitialProjectSelection=\{!requestedCwdDismissed && initialNavigation\.requestedCwd !== null\}/);

  const recovery = source.match(/if \(openRecoveryComposerRef\.current\) \{[\s\S]*?\n    \}/);
  assert.ok(recovery, "cwd adoption has a recovery branch");
  vm.runInContext(`(() => { ${recovery[0]} })()`, context);
  assert.deepEqual(updates.slice(3), ["fresh", "/project", "new:fresh:/project", "draft:new:fresh:/project"]);
  assert.equal(openRecoveryComposerRef.current, false);

  // Fresh install with no sessions or projects: opens the directory picker instead of a blank screen.
  let pickerOpened = false;
  const fresh = setup("?cwd=/gone", {
    activeCwd: null,
    sessionCatalog: [],
    projectPaths: [],
    setRecoveryPickerOpen: (open) => { pickerOpened = open; },
    setRecoveryPickerError: () => {},
    setActiveCwd: () => {},
    handleNewSession: () => {},
    openRecoveryComposerRef: { current: false },
    setRequestedCwdDismissed: () => { throw new Error("must not blank screen before picking"); },
    setInitialCwdError: () => {},
    setInitialCwdStatus: () => {},
  });
  vm.runInContext(`(${click[1]})()`, fresh.context);
  assert.equal(pickerOpened, true);
  assert.deepEqual(fresh.replaced, [{ url: "/pi/", scroll: false }]);

  // Added folders with zero sessions: opens directly in the first folder without arming openRecoveryComposerRef.
  const direct = [];
  const addedRef = { current: false };
  const addedOnly = setup("?cwd=/gone", {
    activeCwd: null,
    sessionCatalog: [],
    projectPaths: ["/added-folder"],
    setRecoveryPickerOpen: () => { throw new Error("unexpected picker"); },
    setRecoveryPickerError: () => {},
    setActiveCwd: (cwd) => direct.push(["active", cwd]),
    handleNewSession: (_id, cwd) => direct.push(["new", cwd]),
    openRecoveryComposerRef: addedRef,
    setRequestedCwdDismissed: (v) => direct.push(["dismissed", v]),
    setInitialCwdError: () => {},
    setInitialCwdStatus: (s) => direct.push(["status", s]),
  });
  vm.runInContext(`(${click[1]})()`, addedOnly.context);
  assert.equal(addedRef.current, false);
  assert.deepEqual(direct, [["dismissed", true], ["status", "idle"], ["active", "/added-folder"], ["new", "/added-folder"]]);
});
}

// === AppShell.terminal.test.mjs ===
{
test("restored workspace tabs retain terminal identity and never request a new shell", () => {
  const first = newTerminalTab("/repo/worktree-a");
  const second = newTerminalTab("/repo/worktree-b");
  assert.notEqual(first.id, second.id);
  const saved = restoreTerminalTabs(JSON.stringify({ tabs: [first, second], activeId: second.id, open: true }));
  assert.deepEqual(saved, {
    tabs: [{ ...first, restored: true }, { ...second, restored: true }],
    activeId: second.id,
    open: true,
  });
});

test("storage corruption cannot create invalid or duplicate terminal tabs", () => {
  assert.deepEqual(restoreTerminalTabs("broken"), { tabs: [], activeId: null, open: false });
  assert.deepEqual(restoreTerminalTabs(null), { tabs: [], activeId: null, open: false });
  const tab = newTerminalTab("/repo");
  const saved = restoreTerminalTabs(JSON.stringify({
    tabs: [null, {}, tab, tab, { ...tab, id: "../../bad" }, { ...tab, cwd: null }],
    activeId: "missing",
  }));
  assert.deepEqual(saved, { tabs: [{ ...tab, restored: true }], activeId: null, open: false });
});
}

// === AppShell.workspace.test.mjs ===
{
const helpers = await createJiti(import.meta.url).import("../lib/chat-workspace-state.ts");
const text = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");
const start = text.indexOf("  useEffect(() => {\n    if (chatWorkspaceRestored ||");
const code = text.slice(start, text.indexOf("  const handleFocusPane =", start));
const script = new Script(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText);

test("shell waits for successful catalog load before restoring and before saving", () => {
  const selected = { id: "a", cwd: "/repo", name: "A" };
  let raw = JSON.stringify({ version: 1, tabs: [{ kind: "session", id: "a" }], activeId: "a" });
  const results = {};
  const scope = { ...helpers, Set, catalogLoaded: false, draftTabsRestored: true, chatWorkspaceRestored: false,
    initialNavigation: { sessionId: null, requestedCwd: null, routines: null }, sessionCatalog: [selected],
    window: { sessionStorage: { getItem: () => raw, setItem: (_key, value) => { raw = value; } } },
    chatTabs: [], chatTabsRef: { current: [] }, activeChatTabId: null, splitChatTabId: null, activeChatPane: "primary", chatSplitRatio: 0.5,
    suppressCwdBumpRef: { current: false }, activeNewSessionDraftKeyRef: { current: null },
    useEffect: (fn) => fn(), router: { replace: (url) => { results.url = url; } },
  };
  for (const name of ["ChatTabs", "ActiveChatTabId", "SplitChatTabId", "ActiveChatPane", "ChatSplitRatio", "SelectedSession", "NewSessionCwd", "ChatWorkspaceRestored"]) scope[`set${name}`] = (value) => { results[name] = value; };
  script.runInNewContext(scope);
  assert.equal(results.ChatTabs, undefined);
  assert.equal(JSON.parse(raw).tabs.length, 1, "the initial empty UI must not overwrite storage");
  scope.catalogLoaded = true;
  script.runInNewContext(scope);
  assert.equal(results.SelectedSession, selected);
  assert.equal(results.ActiveChatTabId, "a");
  assert.equal(results.url, "?session=a");
  assert.equal(results.ChatWorkspaceRestored, true);
});
}
