import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { before, mock } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import React from "react";
import ReactDOM from "react-dom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { jiti, jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";
import { watchCloseRequest } from "../lib/close-watcher.ts";
import { newTerminalTab, nextTerminalNumber, restoreTerminalTabs, sameTerminalCwd, terminalTabLabel } from "./terminal-tab-state.ts";

const session = (id, cwd = "/repo", extra = {}) => ({ id, name: id, cwd, projectKey: cwd, modified: "2026-01-01", ...extra });
const noop = () => {};
const ref = (current) => ({ current });
let shell, browser;
before(async () => {
  // Next's navigation module captures React hooks when first loaded.
  for (const key of ["useState", "useRef", "useMemo", "useEffect", "useLayoutEffect", "useCallback"]) mock.method(React, key, hooks[key]);
  mock.method(React, "useContext", (context) => {
    if (context === AppRouterContext) return browser.router;
    if (context === SearchParamsContext) return browser.search;
    if (context?.displayName === "I18nContext") return { locale: "en", t: (key, params) => params?.error ?? key };
    return null;
  });
  mock.method(React, "use", () => null);
  mock.method(React, "useSyncExternalStore", (_sub, read, server) => read.name === "getMobileSnapshot" ? read() : server());
  const css = registerHooks({ load: (url, context, next) => url.endsWith(".module.css")
    ? { shortCircuit: true, format: "module", source: "export default {};" } : next(url, context) });
  try { shell = await jitiJsx.import("@/components/AppShell.tsx"); } finally { css.deregister(); }
});

function* elements(node) {
  if (Array.isArray(node)) for (const child of node) yield* elements(child);
  else if (React.isValidElement(node)) { yield node; yield* elements(node.props.children); }
}

function renderShell(t, { mobile = false, search = "", raw = null, respond = () => Response.json({}) } = {}) {
  const urls = [], alerts = [], requests = [], writes = [], frames = new Map();
  let frameId = 0;
  browser = { search: new URLSearchParams(search), router: { replace: (url) => urls.push(url) } };
  const location = { pathname: "/pi/", search, origin: "http://localhost" };
  const storage = new Map(raw ? [[workspaceKey, raw]] : []);
  const window = Object.assign(new EventTarget(), { location, innerWidth: 1400, innerHeight: 900, setTimeout, clearTimeout,
    matchMedia: (query) => Object.assign(new EventTarget(), { matches: query === "(max-width: 640px)" && mobile }),
    sessionStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); writes.push(key); }, removeItem: (key) => storage.delete(key) },
  });
  const document = Object.assign(new EventTarget(), {
    visibilityState: "visible", querySelector: () => null, querySelectorAll: () => [], hasFocus: () => true,
    body: { append: noop }, documentElement: { style: { setProperty: noop, removeProperty: noop } },
    createElement: (tag) => ({ children: [], append(...children) { this.children.push(...children); }, setAttribute: noop, addEventListener: noop,
      querySelector: () => null, focus: noop, showModal() { if (tag === "dialog") alerts.push(this); } }),
  });
  const globals = { window, document, requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId; }, cancelAnimationFrame: (id) => frames.delete(id),
    MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
  };
  Object.assign(globalThis, globals);
  let view;
  t.after(() => {
    try { view?.unmount(); } finally { for (const key of Object.keys(globals)) delete globalThis[key]; }
  });
  t.mock.method(ReactDOM, "createPortal", (children) => children);
  t.mock.method(globalThis, "fetch", async (url, options) => { requests.push([url, options]); return respond(url, options); });
  view = hooks.renderHook(shell.AppShell);
  const find = (predicate) => [...elements(view.result)].find(predicate)?.props;
  const sidebar = () => find((node) => node.type.name === "SessionSidebar");
  const tabs = (pane = "primary") => find((node) => node.type.name === "ChatTabBar" && (node.props.pane ?? "primary") === pane);
  const chat = (id) => find((node) => node.props.onFilesChanged && (!id || node.props.session?.id === id));
  const flush = view.flush;
  const afterFrame = () => {
    for (const [id, fn] of [...frames]) { if (frames.delete(id)) fn(); }
    flush();
  };
  return { sidebar, tabs, chat, find, flush, requests, urls, alerts, storage, writes, window, afterFrame,
    layout: (isMobile) => { mobile = isMobile; view.rerender(); },
    catalog: (rows) => { sidebar().onSessionsChange(rows); flush(); },
    select: (row) => { sidebar().onSelectSession(row); flush(); },
  };
}

const { openSessionInNewTab, openSessionPreview, openDraftInTabs, closeChatTab, closeChatTabs,
  switchSessionInPlace, promoteDraftToSession, mergeChatTabPanes } = await jiti.import("@/lib/chat-tab-state.ts");
const { CHAT_WORKSPACE_STORAGE_KEY: workspaceKey } = await jiti.import("@/lib/chat-workspace-state.ts");
const workspace = (tabs, activeId, splitId = null) => JSON.stringify({ version: 1, tabs: tabs.map((id) => ({ kind: "session", id, pane: id === splitId ? "secondary" : "primary" })), activeId, splitId });

function branchCache() {
  const cache = new Map();
  let previous = new Set();
  return { cache,
    report: (id) => cache.set(id, { onLeafChange() {} }),
    commit: (tabs, selected = null) => { previous = shell.pruneBranchCache(cache, previous, shell.sessionLeaseIds(tabs, selected?.id)); },
  };
}

test("split drag previews both surfaces for its pointer, committing once even on lost capture", () => {
  const commits = [], aria = {};
  const grid = { style: {}, getBoundingClientRect: () => ({ left: 100, width: 1000 }) };
  const header = { style: {} };
  const drag = shell.createSplitDragHandlers(ref(grid), ref(header), ref({ setAttribute: (key, value) => { aria[key] = value; } }), (ratio) => commits.push(ratio));
  drag.onPointerDown({ pointerId: 1, clientX: 500, button: 0, isPrimary: true, preventDefault: noop, currentTarget: { setPointerCapture: noop } });
  drag.onPointerMove({ pointerId: 1, clientX: 1100 });
  drag.onPointerMove({ pointerId: 2, clientX: 200 });
  drag.onPointerUp({ pointerId: 2 });
  assert.deepEqual(commits, []);
  assert.equal(grid.style.gridTemplateColumns, "70.8% 0 minmax(0, 1fr)");
  assert.equal(header.style.width, "70.8%");
  assert.equal(aria["aria-valuenow"], "71");
  drag.onLostPointerCapture({ pointerId: 1 });
  drag.onPointerUp({ pointerId: 1 });
  assert.deepEqual(commits, [0.708]);
});

test("only visited panes stay mounted until closed", () => {
  const keys = new Set();
  const mount = (key) => shell.trackMountedChatTab(keys, { dataset: { mountKey: key } });
  assert.equal(shell.shouldMountChatTab(keys, "a", true), true);
  assert.equal(shell.shouldMountChatTab(keys, "b", false), false);
  const a = mount("a"), b = mount("b");
  assert.deepEqual([...keys], ["a", "b"]);
  assert.equal(shell.shouldMountChatTab(keys, "a", false), true);
  b(); assert.deepEqual([...keys], ["a"]);
  a(); assert.equal(keys.size, 0);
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

const { panelChangesScope, panelDockFor, panelViewCwd, panelDockToggleWidth, panelWorktreeFetchCwd, panelWorktreeInfo } = await jiti.import("@/lib/panel-dock.ts");

const { compareFileNames, sortFileTreeSiblings } = await jiti.import("@/lib/file-tree-sort.ts");

test("file tree sorts each sibling group naturally with directories first in both directions", () => {
  const entries = [
    { name: "file10", isDir: false }, { name: "dir10", isDir: true },
    { name: "file2", isDir: false }, { name: "dir2", isDir: true },
  ];
  assert.deepEqual(sortFileTreeSiblings(entries, false).map(({ name }) => name), ["dir2", "dir10", "file2", "file10"]);
  assert.deepEqual(sortFileTreeSiblings(entries, true).map(({ name }) => name), ["dir10", "dir2", "file10", "file2"]);
  assert.equal(entries[0].name, "file10");
});

test("file name sorting groups symbols/numbers/Latin before Han and sorts Han by pinyin regardless of host locale", () => {
  const names = [
    "周报", "上海电气", "us-electricity-era-charts", "奥普特", ".pi",
    "东威科技", "qs_research", "2026Q3财报前瞻", ".agents", "东方电气",
    "中国重汽", "北美缺电", "中国船舶", "北特科技", "第10章", "第2章", "alpha",
  ];
  assert.deepEqual([...names].sort(compareFileNames), [
    ".agents",
    ".pi",
    "2026Q3财报前瞻",
    "alpha",
    "qs_research",
    "us-electricity-era-charts",
    "奥普特",
    "北美缺电",
    "北特科技",
    "第2章",
    "第10章",
    "东方电气",
    "东威科技",
    "上海电气",
    "中国船舶",
    "中国重汽",
    "周报",
  ]);
  assert.deepEqual(
    sortFileTreeSiblings(names.map((name) => ({ name, isDir: true })), true).map(({ name }) => name),
    [
      "周报",
      "中国重汽",
      "中国船舶",
      "上海电气",
      "东威科技",
      "东方电气",
      "第10章",
      "第2章",
      "北特科技",
      "北美缺电",
      "奥普特",
      "us-electricity-era-charts",
      "qs_research",
      "alpha",
      "2026Q3财报前瞻",
      ".pi",
      ".agents",
    ],
  );
});

test("an inserted path is relative inside the chat's cwd, also from a List subfolder, else absolute", () => {
  assert.equal(shell.pathForChatMention("a.ts", "/repo", "/repo"), "a.ts");
  assert.equal(shell.pathForChatMention("a.ts", "/repo/src/lib", "/repo"), "src/lib/a.ts");
  assert.equal(shell.pathForChatMention("a.ts", "C:\\repo\\src", "C:\\repo"), "src/a.ts");
  assert.equal(shell.pathForChatMention("a.ts", "/repo-two", "/repo"), "/repo-two/a.ts");
});

test("an open file docks the project tree, a diff the changes list; none for other tabs or phones", () => {
  assert.deepEqual(panelDockFor({ filePath: "/a/x.ts", cwd: "/a" }, "/a", false), { view: "files", cwd: "/a" });
  assert.deepEqual(panelDockFor({ filePath: "/a/x.ts", cwd: "/a", initialDisplayMode: "diff" }, "/a", false), { view: "changes", cwd: "/a" });
  assert.equal(panelDockFor({ filePath: "/a/x.ts", cwd: "/a" }, "/a", true), null);
  assert.equal(panelDockFor({ cwd: "/a" }, "/a", false), null); // terminal / browser tab
  assert.equal(panelDockFor(null, "/a", false), null);
  assert.deepEqual(panelDockFor({ filePath: "/a/x.ts" }, "/b", false), { view: "files", cwd: "/b" });
  assert.equal(panelDockFor({ filePath: "/a/x.ts" }, null, false), null);
});

test("a docked column follows its file tab's project; full-size views follow the session's", () => {
  const tabA = { filePath: "/work/a/README.md", cwd: "/work/a", initialDisplayMode: "diff" };
  const dock = panelDockFor(tabA, "/work/b", false);
  assert.equal(panelViewCwd("changes", dock, "/work/b"), "/work/a");
  assert.equal(panelViewCwd("files", dock, "/work/b"), "/work/b");
  const treeDock = panelDockFor({ ...tabA, initialDisplayMode: undefined }, "/work/b", false);
  assert.equal(panelViewCwd("files", treeDock, "/work/b"), "/work/a");
  assert.equal(panelViewCwd("changes", null, "/work/b"), "/work/b");
  assert.equal(panelViewCwd("files", null, "/work/b"), "/work/b");
});

test("a column docked for project A beside a B session shows A's uncommitted changes and A's worktrees", () => {
  const turn = { cwd: "/work/b", files: ["/work/b/src/x.ts"] };
  const dock = panelDockFor({ filePath: "/work/a/README.md", cwd: "/work/a", initialDisplayMode: "diff" }, "/work/b", false);
  const changesCwd = panelViewCwd("changes", dock, "/work/b");
  assert.deepEqual(panelChangesScope(changesCwd, turn, "turn"), { scope: "uncommitted", turnFiles: null });
  assert.deepEqual(panelChangesScope("/work/b", turn, "turn"), { scope: "turn", turnFiles: turn.files });

  const sidebar = { forCwd: "/work/b", currentWorktreePath: "/work/b", worktrees: [] };
  const fetchedA = { forCwd: "/work/a", epoch: 0, currentWorktreePath: "/work/a", worktrees: [{ path: "/work/a", branch: "main", isMain: true }, { path: "/work/a-wt", branch: "x", isMain: false }] };
  const filesCwd = panelViewCwd("files", panelDockFor({ filePath: "/work/a/README.md", cwd: "/work/a" }, "/work/b", false), "/work/b");
  assert.equal(panelWorktreeInfo(filesCwd, [sidebar, null]), null); // not in hand: fetch A's
  assert.equal(panelWorktreeInfo(filesCwd, [sidebar, fetchedA]), fetchedA);
  assert.equal(panelWorktreeInfo("/work/b", [sidebar, fetchedA]), sidebar);
});

test("the sidebar browsing A while the focused chat is B: A's docked diff lists A's changes, not B's turn", () => {
  const panelCwd = "/work/a";
  const turn = { cwd: "/work/b", files: ["/work/b/src/x.ts"] };
  const dock = panelDockFor({ filePath: "/work/a/README.md", cwd: "/work/a", initialDisplayMode: "diff" }, panelCwd, false);
  const changesCwd = panelViewCwd("changes", dock, panelCwd);
  assert.equal(changesCwd, "/work/a");
  assert.deepEqual(panelChangesScope(changesCwd, turn, "turn"), { scope: "uncommitted", turnFiles: null });
  assert.deepEqual(panelChangesScope(panelCwd, turn, "turn"), { scope: "uncommitted", turnFiles: null });
  assert.deepEqual(panelChangesScope("/work/a", { cwd: "/work/a", files: [] }, "turn"), { scope: "turn", turnFiles: [] });
  assert.deepEqual(panelChangesScope("/work/a", { cwd: null, files: [] }, "turn"), { scope: "uncommitted", turnFiles: null });
});

test("another project's worktrees: only a success is kept, until worktrees change or a manual refresh", () => {
  const sidebar = { forCwd: "/work/b" };
  assert.equal(panelWorktreeFetchCwd("/work/b", sidebar, null, 0), null);
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, null, 0), "/work/a");
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, { forCwd: "/work/a", epoch: 0 }, 0), null);
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, { forCwd: "/work/a", epoch: 0 }, 1), "/work/a");
  assert.equal(panelWorktreeFetchCwd("/work/a", sidebar, { forCwd: "/work/c", epoch: 1 }, 1), "/work/a");
});

test("showing the column on a narrow panel widens it by the column; hiding gives the width back", () => {
  assert.deepEqual(panelDockToggleWidth(true, 500, null, 600, 220), { width: 720, widenedFrom: 500 });
  assert.deepEqual(panelDockToggleWidth(false, 720, 500, 600, 220), { width: 500, widenedFrom: null });
  assert.deepEqual(panelDockToggleWidth(true, 700, null, 600, 220), { width: null, widenedFrom: null });
  assert.deepEqual(panelDockToggleWidth(false, 700, null, 600, 220), { width: null, widenedFrom: null });
  assert.deepEqual(panelDockToggleWidth(false, 800, 500, 600, 220), { width: null, widenedFrom: null });
});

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

test("Android Back closes an open top panel", (t) => {
  const view = renderShell(t, { mobile: true });
  const watchers = new Set();
  view.window.CloseWatcher = class { constructor() { watchers.add(this); } destroy() { watchers.delete(this); } };
  view.select(session("a"));
  assert.equal(watchers.size, 0);
  view.chat().onSessionStatsPanelOpen();
  view.flush();
  assert.equal(view.chat().sessionStatsOpen, true);
  assert.equal(watchers.size, 1);
  [...watchers][0].onclose();
  view.flush();
  assert.equal(view.chat().sessionStatsOpen, false);
  assert.equal(watchers.size, 0);
});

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

test("a cwd's several terminals restore with their own shell and number; legacy or broken numbers are 1", () => {
  const first = newTerminalTab("/repo");
  const second = newTerminalTab("/repo", 2);
  const other = newTerminalTab("/elsewhere");
  const saved = restoreTerminalTabs(JSON.stringify({ tabs: [first, other, second], activeId: second.id, open: true }));
  assert.deepEqual(saved.tabs, [first, other, second].map((tab) => ({ ...tab, restored: true })));
  assert.equal(saved.activeId, second.id);
  const legacy = restoreTerminalTabs(JSON.stringify({ tabs: [{ id: first.id, cwd: first.cwd }, { ...other, n: "2" }, { ...second, n: 0 }] }));
  assert.deepEqual(legacy.tabs.map((tab) => tab.n), [1, 1, 1]);
});

test("a new terminal takes its cwd's lowest free number, shown from the second on", () => {
  const tabs = [newTerminalTab("/repo"), newTerminalTab("/repo", 3), newTerminalTab("/other", 2)];
  assert.equal(nextTerminalNumber(tabs, "/repo"), 2);
  assert.equal(nextTerminalNumber(tabs, "/repo/"), 2);
  assert.equal(nextTerminalNumber(tabs, "/other"), 1);
  assert.equal(nextTerminalNumber([], "/repo"), 1);
  assert.equal(sameTerminalCwd("C:\\Repo\\App\\", "c:/repo/app"), true);
  assert.equal(sameTerminalCwd("/Repo", "/repo"), false);
  assert.equal(terminalTabLabel(tabs[0], "repo"), "repo");
  assert.equal(terminalTabLabel(tabs[1], "repo"), "repo (3)");
});

test("chat file changes and focus share one coalesced explorer refresh", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = renderShell(t);
  h.select(session("a"));
  h.sidebar().onShowFiles("/repo"); h.flush();
  const refresh = () => h.find((node) => node.type.name === "FilesView").refreshKey;
  h.chat().onFilesChanged(); h.chat().onFilesChanged(); h.window.dispatchEvent(new Event("focus"));
  assert.equal(refresh(), 0);
  t.mock.timers.tick(1000); h.flush(); assert.equal(refresh(), 1);
  h.chat().onFilesChanged(); t.mock.timers.tick(1000); h.flush(); assert.equal(refresh(), 2);
});

test("mobile drawer dismissals don't change the remembered desktop sidebar", (t) => {
  const h = renderShell(t);
  const open = () => h.find((node) => node.props.id === "session-sidebar").className.includes("sidebar-open");
  const toggle = () => {
    const button = h.sidebar().sidebarToggle?.props ?? h.find((node) => node.type === "button" && node.props["aria-controls"] === "session-sidebar");
    button.onClick(); h.flush();
  };
  assert.equal(open(), true);
  for (const desktopOpen of [true, false]) {
    assert.equal(open(), desktopOpen);
    h.layout(true); assert.equal(open(), false);
    toggle(); assert.equal(open(), true);
    h.find((node) => node.props.className?.startsWith?.("sidebar-overlay-backdrop")).onClick(); h.flush();
    h.layout(false); assert.equal(open(), desktopOpen);
    toggle(); assert.equal(open(), !desktopOpen);
  }
});

test("shell waits for successful catalog load before restoring and saving", (t) => {
  const raw = workspace(["a"], "a"), a = session("a");
  const h = renderShell(t, { raw });
  assert.equal(h.sidebar().selectedSessionId, null);
  assert.equal(h.writes.includes(workspaceKey), false);
  assert.equal(h.storage.get(workspaceKey), raw);
  h.catalog([a]);
  assert.equal(h.sidebar().selectedSessionId, "a");
  assert.equal(h.tabs().activeTabId, "a");
  assert.equal(h.urls.at(-1), "?session=a");
  assert.ok(h.writes.includes(workspaceKey));
});

async function openBeforeCatalog(t, raw) {
  const h = renderShell(t, { search: "?session=a", raw, respond: (url) =>
    Response.json(url.startsWith("/api/sessions/a?") ? { info: session("a") } : {}) });
  await turn(); h.flush();
  h.sidebar().onSelectSession(h.sidebar().initialSession, true); h.flush();
  assert.equal(h.tabs().activeTabId, "a");
  return h;
}

test("a late catalog keeps the new split-right draft focused after direct open", async (t) => {
  const h = await openBeforeCatalog(t, workspace(["a", "b"], "a"));
  h.tabs().onSplitNew(); h.flush();
  const draft = h.tabs("secondary").activeTabId;
  h.catalog([session("a"), session("b")]);
  assert.equal(h.tabs().activeTabId, "a");
  assert.equal(h.tabs("secondary").activeTabId, draft);
  assert.equal(h.sidebar().selectedSessionId, null);
  assert.equal(JSON.parse(h.storage.get(workspaceKey)).focusedPane, "secondary");
});

test("a switch before the catalog arrives keeps the user's layout and saves the other tabs", async (t) => {
  const h = await openBeforeCatalog(t, workspace(["a", "b", "c"], "a", "c"));
  h.select(session("d"));
  assert.equal(h.writes.includes(workspaceKey), false);
  h.catalog([session("a"), session("b"), session("c"), session("d")]);
  assert.equal(h.sidebar().selectedSessionId, "d");
  assert.equal(h.tabs().activeTabId, "d");
  const saved = JSON.parse(h.storage.get(workspaceKey));
  assert.deepEqual(saved.tabs.map((tab) => tab.id).sort(), ["a", "b", "c", "d"]);
  assert.ok(saved.tabs.every((tab) => tab.pane === "primary"));
  assert.equal(saved.splitId, null);
});

for (const outcome of ["navigated", "stayed", "refused"]) {
  test(`sidebar fork shares the header guard and handles ${outcome} without replacing the source`, async (t) => {
    const response = Promise.withResolvers();
    const h = renderShell(t, { respond: (url) => url.endsWith("/fork") ? response.promise : Response.json({}) });
    const source = session("source"), other = session("other"), copy = session("copy", "/repo", { name: "Named copy" });
    h.catalog([source, other]);
    h.sidebar().onOpenSessionInNewTab(outcome === "stayed" ? other : source); h.flush();
    const pending = h.sidebar().onForkSession(source); h.flush();
    await h.sidebar().onForkSession(source);
    h.find((node) => node.type.name === "SessionMenu").onForkSession();
    assert.deepEqual(h.requests.filter(([url, opts]) => url.endsWith("/fork") || opts?.body?.includes("fork_branch")).map(([url]) => url), ["/api/sessions/source/fork"]);
    if (outcome === "navigated") { h.sidebar().onOpenSessionInNewTab(other); h.flush(); }
    const previousUrl = h.urls.at(-1), refreshKey = h.sidebar().refreshKey;
    response.resolve(outcome === "refused" ? Response.json({ error: "Nothing to fork" }, { status: 409 }) : Response.json({ sessionId: copy.id, session: copy }));
    await pending; h.flush();
    assert.equal(h.sidebar().forking, false);
    assert.equal(h.sidebar().selectedSessionId, outcome === "stayed" ? copy.id : outcome === "refused" ? source.id : other.id);
    assert.equal(h.urls.at(-1), outcome === "stayed" ? "?session=copy" : previousUrl);
    assert.equal(h.sidebar().refreshKey, refreshKey + Number(outcome !== "refused"));
    assert.equal(h.tabs().tabs.some((tab) => tab.id === copy.id && tab.title === copy.name), outcome !== "refused");
    assert.equal(h.tabs().tabs.some((tab) => tab.id === (outcome === "stayed" ? other.id : source.id)), true);
    assert.equal(h.alerts.length, outcome === "refused" ? 1 : 0);
    if (outcome === "refused") assert.equal(h.alerts[0].children[0].children[0].textContent, "Nothing to fork");
  });
}

test("catalog hydration updates only matching sessions and retains untouched tab objects", () => {
  const a = session("created", "/repo/wt", { name: undefined, transient: true, projectKey: undefined });
  const fork = session("fork", "/repo/wt", { name: "Source title", projectKey: "/known-root", transient: true });
  const missing = { ...a, id: "missing" }, cwdOnly = { ...a, id: "cwd-only" };
  const rows = [{ id: a.id, cwd: a.cwd, firstMessage: "First prompt", projectKey: "/repo" },
    { id: fork.id, cwd: fork.cwd, name: "Fork title", relation: { kind: "side", parentSessionId: a.id } }, { id: cwdOnly.id, cwd: "/new-cwd" }];
  const catalog = new Map(rows.map((row) => [row.id, row]));
  const tabs = [a, fork, missing, cwdOnly].reduce((tabs, row) => openSessionInNewTab(tabs, row, row === fork ? "secondary" : "primary").tabs, []);
  const next = shell.hydrateChatTabs(tabs, catalog);
  assert.deepEqual(next.slice(0, 2).map((tab) => [tab.title, tab.session.projectKey, tab.session.transient]), [["First prompt", "/repo", false], ["Fork title", "/known-root", false]]);
  assert.deepEqual(next.map((tab) => tab.projectKey), ["/repo", "/known-root", missing.cwd, "/new-cwd"]);
  assert.equal(next[1].pane, "secondary");
  assert.equal(next[1].session.relation, rows[1].relation);
  assert.equal(next[2], tabs[2]);
  assert.equal(shell.hydrateChatTabs(next, catalog), next);
  assert.deepEqual(shell.hydrateSelectedSession({ id: fork.id, transient: true }, rows[1]), { ...rows[1], transient: false });
  assert.equal(shell.hydrateSelectedSession(missing, rows[1]), missing);
});

for (const [response, abort, forgets] of [
  [{ reason: "cwd-missing", cwd: "/gone", error: "Directory does not exist" }, false, true],
  [{ reason: "cwd-missing", cwd: "/gone" }, true, false], [{ error: "EACCES", cwd: "/gone" }, false, false],
  [{ error: "Internal error" }, false, false], [null, false, false],
]) {
  test(`requested cwd validation forgets only a live typed missing-folder failure (${response?.error ?? (abort ? "aborted" : "offline")})`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
      if (!response) throw new Error("offline");
      return Response.json(response, { status: response.error === "Internal error" ? 500 : 400 });
    });
    const controller = new AbortController(), urls = [], statuses = ["validating"];
    const pending = shell.validateRequestedCwd("/gone", controller.signal, () => assert.fail("invalid cwd became ready"), (_error, missing) => {
      statuses.push("error");
      if (missing) shell.forgetRequestedCwd({ replace: (url, options) => urls.push([url, options.scroll]) }, { pathname: "/pi/", search: "?cwd=/gone&theme=dark" });
    });
    if (abort) controller.abort();
    await pending;
    assert.deepEqual(statuses, abort ? ["validating"] : ["validating", "error"]);
    assert.deepEqual(urls, forgets ? [["/pi/?theme=dark", false]] : []);
  });
}

test("forgetting a requested cwd retains every other parameter and skips unchanged URLs", () => {
  for (const [search, expected] of [["?cwd=%2Ftmp%2Fgone&sidebar=collapsed&cwd=other&theme=dark", "/pi/?sidebar=collapsed&theme=dark"],
    ["?cwd=%2Ftmp%2Fgone", "/pi/"], ["?theme=light%20blue", null], ["", null]]) {
    const urls = [];
    shell.forgetRequestedCwd({ replace: (url, opts) => urls.push([url, opts.scroll]) }, { search, pathname: "/pi/" });
    assert.deepEqual(urls, expected ? [[expected, false]] : []);
  }
});

for (const kind of ["adopt", "pick", "direct"]) {
  test(`missing directory recovery can ${kind} a project`, async (t) => {
    const h = renderShell(t, { search: "?cwd=/gone&theme=dark", respond: (url) => url === "/api/cwd/validate" ? Response.json({ reason: "cwd-missing", cwd: "/gone", error: "Gone" }, { status: 400 }) : Response.json({ trusted: true }) });
    await turn(); h.flush();
    assert.equal(h.sidebar().skipInitialProjectSelection, true);
    h.catalog(kind === "adopt" ? [session("saved")] : []);
    if (kind === "direct") { h.sidebar().onProjectPathsChange(["/added-folder"]); h.flush(); }
    h.find((node) => node.props.children === "workspace.startNewSession").onClick(); h.flush();
    assert.ok(h.urls.includes("/pi/?theme=dark"));
    if (kind === "pick") {
      assert.ok(h.find((node) => node.type.name === "DirectoryPicker"));
      assert.equal(h.sidebar().skipInitialProjectSelection, true);
    } else {
      assert.equal(h.sidebar().skipInitialProjectSelection, false);
      if (kind === "adopt") { h.sidebar().onCwdChange("/repo"); h.flush(); }
      assert.match(h.tabs().activeTabId, /^draft:new:/);
      assert.equal(h.tabs().tabs[0].newSessionCwd, kind === "direct" ? "/added-folder" : "/repo");
    }
  });
}

function mountHeader(h) {
  const rect = () => ({ top: 0, bottom: 40, left: 0, width: 1100, right: 1100 });
  // The panel lays out against its mounted header and the trigger.
  h.find((node) => node.type === "div" && node.props.style?.background === "var(--bg)" && node.props.style?.flexShrink === 0 && node.props.ref).ref.current = { getBoundingClientRect: rect };
  return rect;
}

test("session info links a fork to its current parent only while it is in the catalog", (t) => {
  const parent = session("parent", "/repo", { name: "Source title" });
  const copy = session("copy", "/repo", { relation: { kind: "fork", originSessionId: parent.id } });
  const h = renderShell(t);
  h.catalog([copy]); h.select(copy);
  mountHeader(h);
  h.chat().onSessionStatsChange({ sessionId: copy.id, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  h.chat().onSessionStatsPanelOpen(); h.flush();
  const link = () => h.find((node) => node.type === "button" && node.props.children === parent.name);
  assert.equal(link(), undefined);
  h.catalog([copy, parent]);
  link().onClick(); h.flush();
  assert.equal(h.sidebar().selectedSessionId, parent.id);
  assert.equal(h.find((node) => node.props.id === "workspace-top-panel"), undefined);
});

test("a cancelled context breakdown cannot overwrite the next response", async (t) => {
  const old = Promise.withResolvers();
  let reads = 0;
  const h = renderShell(t, { respond: (url) => {
    if (!url.endsWith("/context-breakdown")) return Response.json({});
    return ++reads === 1 ? old.promise : Response.json({ tokens: 2 });
  } });
  h.catalog([session("a")]); h.select(session("a")); mountHeader(h);
  h.chat().onSessionStatsPanelOpen(); h.flush();
  const panel = [...elements(h.find((node) => node.props.id === "workspace-top-panel").children)]
    .find((node) => node.type.name === "SessionStatsContent");
  const view = hooks.renderHook(panel.type, { ...panel.props, render: () => null });
  h.chat().onSessionStatsChange({ sessionId: "a", contextUsage: { tokens: 2 } });
  view.rerender(); await turn();
  old.resolve(Response.json({ tokens: 1 })); await turn();
  assert.deepEqual(panel.props.breakdowns.get("a"), { tokens: 2 });
  view.unmount();
});

function openAgents(h) {
  const rect = mountHeader(h);
  h.find((node) => node.type.name === "AgentsTopBarButton").onToggle({ getBoundingClientRect: rect });
  h.flush();
  return h.find((node) => node.type.name === "AgentSessionPanel");
}

for (const mobile of [false, true]) for (const agents of [false, true]) {
  test(`${agents ? "Agents" : "sidebar"} opens and pins the preview in its own pane (${mobile ? "phone" : "split"})`, (t) => {
    const primary = session("primary", mobile ? "/new" : "/old", mobile ? { transient: true, projectKey: undefined } : {}), secondary = session("secondary", "/new");
    const target = session("target", "/new", { relation: { kind: "subagent", parentSessionId: primary.id } });
    const h = renderShell(t, { mobile, raw: mobile ? null : workspace([primary.id, secondary.id], primary.id, secondary.id) });
    h.catalog([primary, secondary, target]);
    if (mobile) { h.sidebar().onOpenSessionInNewTab(primary); h.flush(); }
    else { h.tabs("secondary").onSelectTab(secondary.id); h.flush(); }
    h.sidebar().onSelectSession(target, false, "entry", 1); h.flush();
    assert.equal(h.chat(target.id).searchTarget.entryId, "entry");
    const pane = mobile ? "primary" : "secondary";
    assert.equal(h.tabs(pane).tabs.find((tab) => tab.id === target.id).preview, true);
    const file = `${target.cwd}/README.md`;
    h.chat(target.id).onOpenDiff(file, target.cwd); h.flush();
    h.afterFrame(); h.afterFrame();
    const fileTabs = () => h.find((node) => node.type.name === "TabBar");
    assert.equal(fileTabs().activeTabId, `file:${file}`);
    const panel = () => h.find((node) => node.props.id === "file-panel");
    const panelBefore = panel().className;
    // Select another pane first; the open targets the preview's pane, not the last focused pane.
    h.tabs().onSelectTab(primary.id); h.flush();
    if (!agents) { h.sidebar().onToggleRoutines(); h.flush(); assert.equal(h.sidebar().routinesOpen, true); }
    const onOpen = agents ? openAgents(h).onOpenInNewTab : h.sidebar().onOpenSessionInNewTab;
    onOpen(target); h.flush();
    assert.equal(h.sidebar().routinesOpen, false);
    assert.equal(h.sidebar().selectedSessionId, target.id);
    assert.equal(h.tabs(pane).activeTabId, target.id);
    assert.equal(h.tabs(pane).tabs.find((tab) => tab.id === target.id).preview, false);
    if (!mobile) assert.equal(h.tabs().activeTabId, primary.id);
    assert.equal(h.chat(target.id).searchTarget, null);
    assert.equal(panel().className, panelBefore);
    assert.equal(fileTabs().activeTabId, `file:${file}`);
    assert.equal(h.urls.at(-1), "?session=target");
  });
}

for (const mode of ["replace", "preview", "side", "open side"]) {
  test(`Agents selection closes its panel and handles ${mode}`, (t) => {
    const primary = session("main"), target = session("child", primary.cwd, { relation: { kind: mode.includes("side") ? "side" : "subagent", parentSessionId: primary.id } });
    const h = renderShell(t);
    h.catalog([primary, target]);
    h.sidebar().onOpenSessionInNewTab(primary); h.flush();
    if (mode === "preview") { h.select(target); h.tabs().onSelectTab(primary.id); h.flush(); }
    if (mode === "open side") { h.sidebar().onOpenSessionInNewTab(target); h.tabs().onSelectTab(primary.id); h.flush(); }
    openAgents(h).onSelectSession(target); h.flush();
    assert.equal(h.find((node) => node.type.name === "AgentSessionPanel"), undefined);
    assert.equal(h.sidebar().selectedSessionId, target.id);
    assert.equal(h.urls.at(-1), "?session=child");
    if (mode === "side") {
      assert.deepEqual(h.tabs().tabs.map((tab) => tab.id), [primary.id]);
      assert.equal(h.tabs("secondary").activeTabId, target.id);
    } else {
      assert.deepEqual(h.tabs().tabs.map((tab) => tab.id), mode === "replace" ? [target.id] : [primary.id, target.id]);
      assert.equal(h.tabs().tabs.at(-1).preview, mode === "preview" ? true : undefined);
    }
  });
}
