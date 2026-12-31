import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import React from "react";
import ReactDOM from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { jiti, jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

// jiti dependencies can capture named React exports at import time. Route only shallow renders through the shim.
let shallow = false;
const shallowHooks = { ...hooks, useContext: () => ({ locale: "en", t: (key, values) => values?.count === undefined ? key : `${key}:${values.count}` }),
  useSyncExternalStore: (_sub, _read, server) => server() };
for (const name of ["useState", "useRef", "useMemo", "useEffect", "useLayoutEffect", "useCallback", "useContext", "useSyncExternalStore"]) {
  const original = React[name];
  mock.method(React, name, (...args) => shallow ? shallowHooks[name](...args) : original(...args));
}
const portalBridge = { createPortal: ReactDOM.createPortal };
mock.method(ReactDOM, "createPortal", (...args) => portalBridge.createPortal(...args));

const { SessionSidebar, SessionItem, SessionActivitySummary, InlineRenameInput, getSessionListIndices, sessionRevealScrollTop,
  placeSidebarFilterMenu, buildWorkspaceRows, groupSessionFamilies, projectsOnlyInArchive, workspaceVirtualIndices, sumProjectActivity,
  enqueueProjectPatch, renameProjectAlias } = await jitiJsx.import("@/components/SessionSidebar.tsx");
const { I18nProvider } = await jitiJsx.import("@/hooks/useI18n");
const { UNREAD_SESSIONS_STORAGE_KEY: unreadKey } = await jiti.import("@/lib/unread-state.ts");
const { applyProjectOrderUpdate } = await jiti.import("@/lib/project-groups.ts");
const familyHelpers = await jiti.import("@/lib/session-family.ts");
const noop = () => {};
const session = (id, cwd = "/p", extra = {}) => ({ id, cwd, firstMessage: "Title", modified: "2026-01-01T00:00:00.000Z", ...extra });
const ssr = (Component, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Component, props)));
const row = (props = {}) => ssr(SessionItem, { session: session("root"), isSelected: false, onClick: noop,
  onOpenInNewTab: noop, onTogglePin: noop, onToggleRead: noop, onToggleArchive: noop, onRequestDelete: noop, ...props });

function* elements(node) {
  if (Array.isArray(node)) for (const child of node) yield* elements(child);
  else if (React.isValidElement(node)) { yield node; yield* elements(node.props.children); }
}

function mockHooks(t) {
  shallow = true;
  t.after(() => { shallow = false; });
}

function renderSidebar(t, options = {}) {
  mockHooks(t);
  let props = { selectedCwd: "/p", pinnedCwds: [], onSelectSession: noop, onNewSession: noop, onUpdatePinnedCwds: noop, ...options.props };
  const requests = [], writes = [], notices = [], closed = [], sessions = options.sessions ?? [session("root")];
  const storage = new Map(Object.entries(options.storage ?? {}));
  const localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); writes.push([key, value]); }, removeItem: (key) => storage.delete(key) };
  const window = Object.assign(new EventTarget(), { localStorage, innerHeight: 800, innerWidth: 1000, matchMedia: () => ({ matches: false }) });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => options.attended !== false, querySelector: () => null, body: {} });
  const globals = { window, document, requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
    ResizeObserver: class { observe() {} disconnect() {} }, CSS: { escape: (id) => id } };
  Object.assign(globalThis, globals);
  let view, markers, version = 1;
  const projectOrder = [...new Set([...(props.pinnedCwds ?? []), ...sessions.map((row) => row.projectKey ?? row.projectRoot ?? row.cwd)])];
  t.after(() => {
    try { view?.unmount(); } finally { for (const key of Object.keys(globals)) delete globalThis[key]; }
  });
  const portal = t.mock.method(portalBridge, "createPortal", (children) => children);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = { url, method: init?.method ?? "GET", body: init?.body && JSON.parse(init.body) };
    requests.push(request);
    const reply = options.respond?.(request, init);
    if (reply) return reply;
    if (url === "/api/sessions") return Response.json({ sessions, pinnedSessionIds: [], projectOrder, sessionListVersion: version, ...options.list });
    if (url.startsWith("/api/agent/running")) return Response.json({ serverNow: 150, sessionListVersion: version, ...options.poll });
    return Response.json({});
  });
  props = { onBackgroundTaskDone: (ids) => notices.push(ids), onSessionDeleted: (id) => closed.push(id), onSessionMarkersChange: (value) => { markers = value; }, ...props };
  view = hooks.renderHook(SessionSidebar, props);
  window.dispatchEvent(new Event("pointerdown"));
  const nodes = (filter) => [...elements(view.result)].filter(filter);
  const find = (filter) => nodes(filter)[0]?.props;
  const rerender = (next) => view.rerender(props = { ...props, ...next });
  const settled = async () => { await turn(); view.flush(); };
  const label = (name) => find((node) => node.props["aria-label"] === name);
  const action = (name) => find((node) => node.type === "button" && node.props.children === name);
  const project = (key = "/p") => find((node) => node.key === `workspace:${key}`);
  const openMenu = (key = "/p", y = 795) => { project(key).onContextMenu({ preventDefault: noop, stopPropagation: noop, clientX: 30, clientY: y }); view.flush(); };
  const archive = () => { label("sidebar.filterMenu").onClick(); view.flush(); find((node) => node.props.role === "menuitemcheckbox").onClick(); view.flush(); };
  const row = (id) => find((node) => node.type === SessionItem && node.props.session.id === id);
  const select = (key) => { openMenu(key); action("sidebar.selectSessions").onClick(); view.flush(); };
  const poll = async (data) => {
    options.poll = data;
    document.dispatchEvent(new Event("visibilitychange"));
    await settled();
  };
  return { requests, writes, notices, closed, storage, localStorage, window, document, portal, nodes, find, label, action, openMenu, archive, row, project, select,
    rerender, settled, poll, flush: view.flush, get markers() { return markers; }, updateList: () => rerender({ refreshKey: ++version }),
  };
}

for (const first of ["detail", "catalog", "user"]) test(`linked session restores only once when ${first} arrives first`, async (t) => {
  const list = Promise.withResolvers(), selected = [];
  const target = session("linked", "/project");
  const h = renderSidebar(t, {
    props: { selectedCwd: null, initialSessionId: target.id, onSelectSession: (row, restore) => selected.push([row.id, restore]) },
    respond: ({ url }) => url === "/api/sessions" && list.promise,
  });
  if (first === "user") h.rerender({ selectedSessionId: "another" });
  if (first !== "catalog") h.rerender({ initialSession: target });
  assert.deepEqual(selected, first === "detail" ? [[target.id, true]] : []);
  list.resolve(Response.json({ sessions: [target], sessionListVersion: 1, pinnedSessionIds: [], projectOrder: [target.cwd] }));
  await h.settled();
  h.rerender({ initialSession: target });
  assert.deepEqual(selected, first === "user" ? [] : [[target.id, true]]);
});

for (const listed of [true, false]) test(`early running poll waits for the initial catalog (listed: ${listed})`, async (t) => {
  const first = Promise.withResolvers();
  let pending = true;
  const h = renderSidebar(t, {
    poll: { runningSessionIds: ["root"] },
    respond: ({ url }) => pending && url === "/api/sessions" && first.promise,
  });
  const reads = () => h.requests.filter(({ url }) => url === "/api/sessions").length;
  await h.settled();
  assert.equal(reads(), 1);
  pending = false;
  first.resolve(Response.json({ sessions: listed ? [session("root")] : [], sessionListVersion: 1, pinnedSessionIds: [], projectOrder: ["/p"] }));
  await h.settled();
  assert.equal(reads(), listed ? 1 : 2);
});

for (const initial of [true, false]) test(`a stalled ${initial ? "initial list" : "version refresh"} releases the running poll after 15 s`, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let polls = 0, lists = 0, stalled;
  const h = renderSidebar(t, { props: { visibleSessionIds: ["root"] }, respond: ({ url, method }, { signal } = {}) => {
    if (url.startsWith("/api/agent/running")) {
      polls++;
      const running = !initial && polls === 1;
      return Response.json({ serverNow: 150, sessionListVersion: running ? 1 : 2, runningSessionIds: running ? ["root"] : [] });
    }
    if (url !== "/api/sessions" || method !== "GET") return;
    if (++lists === (initial ? 1 : 2)) {
      stalled = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (lists > 1) return Response.json({ sessions: [session("updated")], pinnedSessionIds: [], projectOrder: ["/p"], sessionListVersion: 2 });
  } });
  const tick = async (ms) => { t.mock.timers.tick(ms); await h.settled(); };
  await h.settled();
  if (!initial) {
    assert.equal(h.row("root").isRunning, true);
    await tick(2500);
  }
  const before = polls;
  await tick(14_999);
  assert.equal(stalled.aborted, false);
  await tick(1);
  assert.equal(stalled.aborted, true);
  assert.equal(polls, before);
  assert.equal(h.find((node) => typeof node.props.children === "string" && node.props.children.startsWith("AbortError")), undefined);
  if (!initial) assert.equal(h.row("root").isRunning, false, "keep the list but apply the poll’s completion");
  await tick(2500);
  assert.equal(polls, before + 1);
  assert.equal(lists, initial ? 2 : 3, "retry the version the stalled list never supplied");
  assert.ok(h.row("updated"));
});

test("a hung foreground running poll aborts at 15 s and polling continues", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let polls = 0, stalled;
  const h = renderSidebar(t, { respond: ({ url }, { signal } = {}) => {
    if (!url.startsWith("/api/agent/running") || ++polls !== 1) return;
    stalled = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const tick = async (ms) => { t.mock.timers.tick(ms); await h.settled(); };
  await h.settled();
  await tick(14_999);
  assert.equal(stalled.aborted, false);
  await tick(1);
  assert.equal(stalled.aborted, true);
  await tick(2500);
  assert.equal(polls, 2);
  await tick(2500);
  assert.equal(polls, 3);
});

test("a returning page retries a hung running poll once, after 11 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let hung = false;
  const h = renderSidebar(t, { respond: ({ url }) => hung && url.startsWith("/api/agent/running") && new Promise(noop) });
  await h.settled();
  const polls = () => h.requests.filter(({ url }) => url.startsWith("/api/agent/running")).length;
  hung = true;
  const before = polls();
  await h.poll();
  t.mock.timers.tick(10_999);
  assert.equal(polls(), before + 1);
  t.mock.timers.tick(1);
  assert.equal(polls(), before + 2);
  t.mock.timers.tick(60_000);
  assert.equal(polls(), before + 2, "one retry only");
});

test("a page hidden during a poll keeps its slow poll while the catalog reload hangs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = Promise.withResolvers();
  let hung = false;
  const h = renderSidebar(t, { respond: ({ url }) => hung && (url.startsWith("/api/agent/running") ? answer.promise : url === "/api/sessions" && new Promise(noop)) });
  await h.settled();
  const polls = () => h.requests.filter(({ url }) => url.startsWith("/api/agent/running")).length;
  hung = true;
  await h.poll();
  const before = polls();
  h.document.visibilityState = "hidden";
  h.document.dispatchEvent(new Event("visibilitychange"));
  answer.resolve(Response.json({ serverNow: 151, sessionListVersion: 2 }));
  await h.settled();
  t.mock.timers.tick(30_000);
  assert.equal(polls(), before + 1);
});

test("a folded group shows only its most urgent state as one dot, without counts", () => {
  const render = (activity, props = {}) => ssr(SessionActivitySummary, { activity, ...props });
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
});

test("session rows use one compact line without message counts", () => {
  const title = "A complete title " + "long enough to overflow ".repeat(5);
  const html = ssr(SessionItem, {
    session: { id: "example", name: title, firstMessage: "", modified: new Date(Date.now() - 120 * 60_000).toISOString(), messageCount: 987654 },
    isSelected: true,
    onClick() {},
  });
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
  const warm = ssr(SessionItem, {
    session: { id: "warm", name: "Warm", firstMessage: "", modified: new Date().toISOString(), messageCount: 1 },
    isSelected: false, cacheKeepaliveNextAt: Date.now() + 60_000, onClick() {},
  });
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

test("a row's state is one dot left of the title; waiting and error also replace the time with a word", () => {
  const session = { id: "parked", name: "Parked", firstMessage: "", modified: new Date().toISOString(), messageCount: 1 };
  const render = (props) => ssr(SessionItem, {
    session, isSelected: false, onClick() {}, onTogglePin() {}, ...props,
  });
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
});

test("session menu orders normal archive and manual-read actions, toggles labels, and disables running archives", (t) => {
  const previous = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { innerWidth: 1000, innerHeight: 800 };
  globalThis.document = { body: {} };
  const portal = t.mock.method(portalBridge, "createPortal", (children, container) => {
    assert.equal(container, globalThis.document.body);
    return children;
  });
  t.after(() => {
    if (previous === undefined) delete globalThis.window; else globalThis.window = previous;
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
  });
  const html = row({ menuAt: { x: 20, y: 20 } });
  assert.equal(portal.mock.callCount(), 1);
  const items = [...html.matchAll(/<button[^>]*role="menuitem"[^>]*>([\s\S]*?)<\/button>/g)]
    .map((match) => match[1].replace(/<[^>]+>/g, "").trim());
  assert.deepEqual(items, ["Open in new tab", "Pin session", "Rename", "Mark as unread", "Archive", "Delete"]);
  assert.match(row({ menuAt: { x: 20, y: 20 }, isArchived: true, isUnread: true }), /Mark as read[\s\S]*Unarchive/);
  assert.match(row({ menuAt: { x: 20, y: 20 }, isRunning: true }), /role="menuitem" disabled=""[^>]*>[\s\S]*?Archive/);
  assert.doesNotMatch(html, /class="is-danger"[^>]*>[\s\S]*?Archive/);
  assert.doesNotMatch(row({ menuAt: { x: 20, y: 20 }, session: { id: "draft", transient: true, firstMessage: "Draft", modified: "2026-01-01T00:00:00.000Z" } }), />Archive</);
  assert.doesNotMatch(row().split('role="menu"')[0], />Archive</);
});

function workspaceRows(scope) {
  const archived = scope.allFamilies.filter((family) => familyHelpers.isFamilyArchived(family, scope.archivedSessionIds, scope.runningSessionIds));
  const hidden = projectsOnlyInArchive(scope.allFamilies, archived, scope.selectedProject?.key);
  return buildWorkspaceRows({
    familiesByProject: groupSessionFamilies(scope.allFamilies), draggedProjectKey: null, selectionProjectKey: null,
    sidebarProjectEntries: scope.workspaceProjects.filter((project) => !hidden.has(project.key)).map((project) => ({ project })), ...scope,
  });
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

test("relative project moves are optimistic and queued, then reconcile pending intentions and surface failure", async (t) => {
  let order = ["a", "b", "c"], serverOrder = order, queue = Promise.resolve();
  const pending = [], requests = [], events = [];
  t.mock.method(globalThis, "fetch", (url, options) => {
    assert.equal(url, "/api/sessions");
    assert.equal(options.method, "PATCH");
    return new Promise((resolve) => requests.push({ body: JSON.parse(options.body), resolve }));
  });
  const move = (body) => {
    pending.push(body);
    order = applyProjectOrderUpdate(order, body);
    queue = enqueueProjectPatch(queue, body, () => pending.shift(), async () => {
      order = pending.reduce(applyProjectOrderUpdate, serverOrder);
      events.push("reload");
    }, (error) => events.push(error));
    return queue;
  };
  const first = move({ move: "a", after: "b" });
  const second = move({ move: "c", before: "b" });
  assert.deepEqual(order, ["c", "b", "a"]);
  await Promise.resolve();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { move: "a", after: "b" });
  requests[0].resolve({ ok: false, json: async () => ({ error: "Move refused" }) });
  await first;
  assert.deepEqual(events, ["reload", "Move refused"]);
  assert.deepEqual(order, ["a", "c", "b"]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, { move: "c", before: "b" });
  serverOrder = applyProjectOrderUpdate(serverOrder, requests[1].body);
  requests[1].resolve({ ok: true });
  await second;
  assert.deepEqual(order, serverOrder);
  assert.equal(pending.length, 0);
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

function renameHarness(t, reload = true) {
  let names = new Map([["p", "original"], ["other", "other-original"]]);
  const server = new Map(names), pendingProjectRenames = { current: 0 }, projectRenameQueues = new Map();
  const responses = new Map(), calls = [], errors = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const { projectKey, name } = JSON.parse(options.body);
    calls.push(name);
    const response = await responses.get(name).promise;
    if (response.ok) server.set(projectKey, name);
    return response;
  });
  return {
    calls, errors, server, pendingProjectRenames, projectRenameQueues,
    get names() { return names; },
    submit(name, key = "p") {
      responses.set(name, Promise.withResolvers());
      return renameProjectAlias(key, name, names.get(key), projectRenameQueues, pendingProjectRenames,
        (update) => { names = update(names); }, async () => { if (reload && !pendingProjectRenames.current) names = new Map(server); },
        (error) => errors.push(error));
    },
    reply: (name, ok) => responses.get(name).resolve({ ok, status: ok ? 200 : 500, json: async () => ({ error: `refused ${name}` }) }),
  };
}

test("same-project renames serialize even when the newer HTTP reply is ready first", async (t) => {
  const h = renameHarness(t);
  const first = h.submit("older");
  const second = h.submit("newer");
  assert.equal(h.names.get("p"), "newer", "both submissions apply optimistically");
  await turn();
  assert.deepEqual(h.calls, ["older"], "the newer PATCH must not start yet");
  h.reply("newer", true); // A concurrent implementation would persist this before the older request.
  await turn();
  assert.equal(h.server.get("p"), "original");
  h.reply("older", true);
  await Promise.all([first, second]);
  assert.deepEqual(h.calls, ["older", "newer"]);
  assert.equal(h.server.get("p"), "newer");
  assert.equal(h.names.get("p"), "newer");
  assert.equal(h.pendingProjectRenames.current, 0);
  assert.equal(h.projectRenameQueues.size, 0);
});

test("queued failures roll back to the last confirmed name, not a failed optimistic name", async (t) => {
  for (const firstOk of [false, true]) {
    for (const secondOk of [false, true]) {
      const h = renameHarness(t, false); // Also restore correctly if the reconciliation GET fails.
      const first = h.submit("older");
      const second = h.submit("newer");
      await turn();
      h.reply("older", firstOk);
      await first;
      await turn();
      assert.equal(h.names.get("p"), "newer", "an earlier failure cannot discard the latest intent");
      h.reply("newer", secondOk);
      await second;
      const expected = secondOk ? "newer" : firstOk ? "older" : "original";
      assert.equal(h.names.get("p"), expected);
      assert.equal(h.server.get("p"), expected);
      assert.equal(h.errors.length, Number(!firstOk) + Number(!secondOk));
      assert.equal(h.pendingProjectRenames.current, 0);
      assert.equal(h.projectRenameQueues.size, 0);
    }
  }
});

test("a different project's write is independent and a single failure restores its alias", async (t) => {
  const h = renameHarness(t);
  const first = h.submit("older");
  const other = h.submit("other-new", "other");
  await turn();
  assert.deepEqual(h.calls, ["older", "other-new"]);
  h.reply("other-new", false);
  await other;
  assert.equal(h.names.get("other"), "other-original");
  assert.equal(h.names.get("p"), "older");
  h.reply("older", true);
  await first;
});

test("virtualization retains the renaming project as well as the focused session across scrolls", () => {
  const workspaceRows = Array.from({ length: 2000 }, (_, index) => index % 20 === 0
    ? { kind: "workspace", project: { key: `p${index}` } }
    : { kind: "session", family: { root: { id: `s${index}` } } });
  for (const renamingProjectKey of ["p0", "p1980"]) {
    for (const listScrollTop of [0, 10000, 50000]) {
      const indices = workspaceVirtualIndices(workspaceRows, listScrollTop, 335, "s1999", renamingProjectKey);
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

test("reveal leaves fully visible rows and uses nearest edges for clipped rows", () => {
  assert.equal(sessionRevealScrollTop(1, 0, 104), 0);
  assert.equal(sessionRevealScrollTop(1, 40, 104), 32);
  assert.equal(sessionRevealScrollTop(3, 0, 100), 28);
});

test("folder summaries add statuses and routine names; pinned and other-project summaries omit routines", () => {
  const a = { running: 1, awaiting: 0, unread: 2, error: 0, keepalive: 1, routines: ["first"] };
  const b = { running: 2, awaiting: 1, unread: 0, error: 3, keepalive: 0, routines: ["second"] };
  const total = { running: 3, awaiting: 1, unread: 2, error: 3, keepalive: 1 };
  assert.deepEqual(sumProjectActivity([a, undefined, b]), total);
  assert.deepEqual(sumProjectActivity([a, b], true), { ...total, routines: ["first", "second"] });
  assert.deepEqual(a.routines, ["first"]);
});


test("storage adoption replaces dated markers without echoing them; completion still writes locally", async (t) => {
  const h = renderSidebar(t, { sessions: [session("keep"), session("new"), session("stale"), session("local")], storage: { [unreadKey]: '{"stale":1,"keep":2}' } });
  await h.settled();
  const marked = () => [...h.markers.unread];
  const receive = (key, newValue, storageArea = h.localStorage) => {
    h.window.dispatchEvent(Object.assign(new Event("storage"), { key, newValue, storageArea })); h.flush();
  };
  const unreadWrites = () => h.writes.filter(([key]) => key === unreadKey);
  receive("other", "{}"); receive(unreadKey, "{}", {});
  assert.deepEqual(marked(), ["stale", "keep"]);
  receive(unreadKey, '{"keep":2,"new":3}');
  assert.deepEqual(marked(), ["keep", "new"]);
  const unchanged = h.markers.unread;
  receive(unreadKey, '{"new":3,"keep":2}'); assert.equal(h.markers.unread, unchanged);
  assert.equal(unreadWrites().length, 0);
  h.row("local").onToggleRead(); h.flush();
  assert.deepEqual(marked(), ["keep", "new", "local"]);
  for (const value of [null, "{broken", "{}", "[]"]) { receive(unreadKey, value); assert.deepEqual(marked(), []); }
  assert.equal(unreadWrites().length, 1);
});

for (const visible of [[], ["other", "parent"], ["parent", "other"]]) for (const attended of [true, false]) {
  test(`completion waits for all waves and respects Stop (${visible.join("/") || "background"}, ${attended ? "attended" : "away"})`, async (t) => {
    const parent = session("parent"), child = session("child", "/p", { relation: { kind: "subagent", parentSessionId: parent.id } });
    const h = renderSidebar(t, { sessions: [parent, child], attended, props: { visibleSessionIds: visible } });
    await h.settled();
    const poll = (runningSessionIds, subagentsActiveSessionIds = [], completionNotificationSuppressedSessionIds = [child.id]) => h.poll({
      runningSessionIds, subagentsActiveSessionIds, completionNotificationSuppressedSessionIds, completedAt: { parent: 150 },
    });
    const wave = () => poll([parent.id, child.id], [parent.id]);
    await wave(); await poll([child.id], [parent.id]); await poll([], [parent.id]); await poll([parent.id]);
    assert.deepEqual([...h.markers.unread], []);
    assert.deepEqual(h.notices, []);
    await poll([]);
    const seen = attended && visible.length > 0;
    assert.deepEqual([...h.markers.unread], seen ? [] : [parent.id]);
    assert.deepEqual(h.notices, seen ? [] : [[parent.id]]);
    await poll([]); assert.equal(h.notices.length, seen ? 0 : 1);
    await poll([parent.id]); await poll([]); assert.equal(h.notices.length, seen ? 0 : 2);
    await wave(); await poll([child.id], [parent.id], [parent.id, child.id]); await poll([], [parent.id], [parent.id]); await poll([], [], [parent.id]);
    assert.deepEqual([...h.markers.unread], []);
    assert.equal(h.notices.length, seen ? 0 : 2);
  });
}

test("archive actions are optimistic, reload once, clear the pin and surface a refusal", async (t) => {
  const fixture = { list: { pinnedSessionIds: ["root"] }, respond: ({ method, url }) => {
    if (method === "PATCH") { assert.match(url, /^\/api\/sessions(?:\/root)?$/); return patch.promise; }
  } };
  let patch = Promise.withResolvers();
  const h = renderSidebar(t, fixture);
  await h.settled();
  assert.equal(h.row("root").isPinned, true);
  h.requests.length = 0;
  h.row("root").onToggleArchive(); h.flush();
  assert.equal(h.row("root"), undefined);
  assert.deepEqual(h.requests, [{ url: "/api/sessions/root", method: "PATCH", body: { archived: true } }]);
  fixture.list = { archivedSessionIds: { root: "2026-02-01T00:00:00.000Z" } };
  patch.resolve(Response.json({})); await h.settled();
  assert.equal(h.requests.filter((r) => r.method === "GET" && r.url === "/api/sessions").length, 1);
  h.archive();
  const folded = h.project();
  [...elements(folded.children)].find((node) => node.type === "button").props.onClick(); h.flush();
  assert.equal(h.row("root").isArchived, true);
  assert.equal(h.row("root").isPinned, false);
  patch = Promise.withResolvers();
  h.row("root").onToggleArchive(); h.flush();
  assert.equal(h.row("root").isArchived, false);
  patch.resolve(Response.json({ error: "Archive refused" }, { status: 409 })); await h.settled();
  const messages = h.nodes((node) => node.props.children === "Archive refused");
  assert.equal(messages.length, 1);
  h.archive();
  if (!h.row("root")) { [...elements(h.project().children)].find((node) => node.type === "button").props.onClick(); h.flush(); }
  assert.equal(h.row("root").isArchived, true);
});

test("Android Back closes a row's menu or delete confirm", async (t) => {
  const h = renderSidebar(t);
  const watchers = new Set();
  h.window.CloseWatcher = class { constructor() { watchers.add(this); } destroy() { watchers.delete(this); } };
  await h.settled();
  const confirm = () => h.find((node) => node.props.role === "alertdialog");
  for (const [open, isOpen] of [
    [() => h.row("root").onOpenMenu(10, 10), () => Boolean(h.row("root").menuAt)],
    [() => h.openMenu(), () => Boolean(h.action("sidebar.selectSessions"))],
    [() => h.row("root").onRequestDelete(10, 10), () => Boolean(confirm())],
  ]) {
    assert.equal(watchers.size, 0);
    open(); h.flush();
    assert.equal(isOpen(), true);
    assert.equal(watchers.size, 1);
    [...watchers][0].onclose(); h.flush();
    assert.equal(isOpen(), false);
  }
  assert.equal(watchers.size, 0);
});

test("project selection is scoped, Escape respects busy state, and bulk delete reconciles only successful ids", async (t) => {
  const sessions = [session("a"), session("b", "/p", { name: "Parent" }), session("other", "/other")];
  const deleting = Promise.withResolvers();
  const h = renderSidebar(t, { sessions, respond: ({ method }) => method === "DELETE" ? deleting.promise : undefined });
  await h.settled(); h.select("/p");
  const bar = () => h.find((node) => node.props.role === "toolbar");
  const all = () => h.label("sidebar.selectAllSessions");
  const button = (label) => [...elements(bar().children)].find((node) => node.type === "button" && node.props.children === label).props;
  const escape = (prevented = false) => {
    const e = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    if (prevented) e.preventDefault();
    h.document.dispatchEvent(e); h.flush(); return e.defaultPrevented;
  };
  assert.equal(all().checked, false);
  assert.equal(button("sidebar.archive").disabled, true);
  assert.equal(button("sidebar.delete").disabled, true);
  assert.equal(h.row("other")?.selection, undefined);
  escape(true); assert.ok(bar());
  assert.equal(escape(), true); assert.equal(bar(), undefined);
  h.select("/p"); h.row("a").selection.onToggle(false); h.flush();
  const input = {}; all().ref(input); assert.equal(input.indeterminate, true);
  all().onChange(); h.flush(); assert.equal(all().checked, true);
  const box = () => ({ right: 160, bottom: 18 });
  button("sidebar.delete").onClick({ currentTarget: { getBoundingClientRect: box } }); h.flush();
  const confirm = h.find((node) => node.props.role === "alertdialog");
  [...elements(confirm.children)].find((node) => node.props.children === "sidebar.delete").props.onClick(); h.flush();
  assert.equal(escape(), true); assert.equal(bar()["aria-busy"], true);
  assert.deepEqual(h.requests.at(-1), { url: "/api/sessions", method: "DELETE", body: { ids: ["a", "b"] } });
  const before = h.requests.length;
  sessions.splice(0, 1);
  deleting.resolve(Response.json({ results: [{ id: "a", ok: true }, { id: "b", ok: false, code: "child_running" }] }));
  await h.settled();
  assert.deepEqual(h.closed, ["a"]);
  assert.equal(bar(), undefined);
  assert.equal(h.requests.slice(before).filter((r) => r.method === "GET" && r.url === "/api/sessions").length, 1);
  const failed = h.find((node) => node.props.role === "alertdialog");
  assert.deepEqual([...elements(failed.children)].filter((node) => node.props.id).map((node) => node.props.children), ["sidebar.deleteSessionsFailed:1", "Parent: sidebar.deleteChildRunning"]);
});

for (const offline of [false, true]) {
  test(`manual reads keep the click-time boundary after ${offline ? "an offline poll" : "a running refusal"}`, async (t) => {
    const options = { storage: { [unreadKey]: '{"root":100}' }, poll: { completedAt: { root: 100 } } };
    const h = renderSidebar(t, options);
    await h.settled(); h.row("root").onToggleRead(); h.flush();
    let readAt = {};
    options.respond = (request) => {
      if (!request.url.startsWith("/api/agent/running")) return;
      if (offline) throw new Error("offline");
      return Response.json({ serverNow: 200, sessionListVersion: 1, runningSessionIds: ["root"], readAt });
    };
    await h.poll();
    if (!offline) await h.poll(); // Pending ids suppress duplicate reads while running.
    options.respond = ({ url, body }) => {
      if (!url.startsWith("/api/agent/running")) return;
      if (body) readAt = { root: body.observedAt };
      return Response.json({ serverNow: 400, sessionListVersion: 1, completedAt: { root: 300 }, readAt });
    };
    await h.poll(); await h.poll(); await h.poll();
    const reads = h.requests.filter((r) => r.body?.readSessionIds).map((r) => r.body.observedAt);
    assert.deepEqual(reads, [150, 150]);
    assert.ok(readAt.root < 300);
  });
}

test("polls send known versions and retain omitted reads until an update or explicit deletion", async (t) => {
  const h = renderSidebar(t, { storage: { [unreadKey]: '{"root":100}' }, poll: { readAtVersion: "v1", readAt: { root: 200 }, completedAtVersion: 1, completedAt: { root: 190 } } });
  await h.settled();
  const request = () => h.requests.findLast((r) => r.url.startsWith("/api/agent/running"));
  await h.poll({ readAtVersion: "v1", completedAtVersion: 1 });
  assert.match(request().url, /readAtVersion=v1&completedAtVersion=1$/);
  assert.deepEqual([...h.markers.unread], []);
  h.rerender({ visibleSessionIds: ["root"] });
  await h.poll({ readAtVersion: "v2", readAt: { root: 250 }, completedAtVersion: 2, completedAt: {} });
  assert.equal(request().body.readAtVersion, "v1");
  assert.equal(request().body.completedAtVersion, 1);
  h.rerender({ visibleSessionIds: [] });
  await h.poll({ readAtVersion: "v2", completedAtVersion: 2 });
  assert.match(request().url, /readAtVersion=v2&completedAtVersion=2$/);
  const receive = (at) => h.window.dispatchEvent(Object.assign(new Event("storage"), { key: unreadKey, newValue: JSON.stringify({ root: at }), storageArea: h.localStorage }));
  receive(225); h.flush(); await h.poll({ readAtVersion: "v2" }); assert.deepEqual([...h.markers.unread], []);
  receive(300); h.flush(); await h.poll({ readAtVersion: "v3", readAt: {} }); assert.deepEqual([...h.markers.unread], ["root"]);
  await h.poll({ readAtVersion: "v3" }); assert.match(request().url, /readAtVersion=v3$/);
});

for (const archived of [false, true]) for (const height of [900, 640]) {
  test(`project menu keeps every item in view (${archived ? "archive" : "main"}, ${height}px)`, async (t) => {
    let paths = ["/p", "/keep"];
    const h = renderSidebar(t, { sessions: archived ? [session("a")] : [], list: archived ? { archivedSessionIds: { a: "2026-02-01" } } : {},
      props: { pinnedCwds: paths, onUpdatePinnedCwds: (update) => { paths = update(paths); } } });
    await h.settled();
    h.window.innerHeight = height;
    if (archived) h.archive();
    h.openMenu("/p", height - 5);
    const menu = h.find((node) => node.props.role === "menu" && node.props.className.includes("project-context-menu"));
    const items = [...elements(menu.children)].filter((node) => node.props.role === "menuitem");
    assert.equal(items.length, archived ? 3 : 9);
    const remove = items.find((node) => node.props.children === "sidebar.removeEmptyProject");
    if (archived) assert.equal(remove, undefined);
    else { remove.props.onClick(); assert.deepEqual(paths, ["/keep"]); }
    const element = { offsetHeight: items.length * (height === 900 ? 28 : 32) + 10, style: {} };
    menu.ref(element); menu.ref(null);
    const top = Number.parseFloat(element.style.top);
    assert.ok(top >= 4);
    assert.equal(top + element.offsetHeight, height - 4);
    assert.equal(menu.style.overflowY, "auto");
  });
}

for (const [cwd, root, status, target] of [["/added-empty", "/added-empty", 403, "/added-empty"], ["/repo-worktrees/feat", "/repo", 403, "/repo"], ["/gone", "/gone", 400, null]]) {
  test(`unselected project New Chat resolves ${cwd}`, async (t) => {
    const drafts = [];
    const item = session("item", cwd, { projectRoot: root });
    const h = renderSidebar(t, { sessions: [item], props: { selectedCwd: "/other", pinnedCwds: ["/other", root], onNewSession: (_id, path) => drafts.push(path) },
      respond: ({ url }) => url === `/api/worktrees?cwd=${encodeURIComponent(cwd)}` ? Response.json(status === 403 ? { error: "Access denied" } : { reason: "cwd-missing", cwd }, { status }) : undefined });
    await h.settled();
    const add = [...elements(h.project(root).children)].find((node) => node.props.className?.includes("workspace-new-session"));
    add.props.onClick(); await h.settled();
    assert.deepEqual(drafts, target ? [target] : []);
    assert.equal(Boolean(h.find((node) => node.type.name === "DirectoryPicker")), !target);
  });
}

test("a refused session rename shows the server error in the sidebar", async (t) => {
  const h = renderSidebar(t, { respond: ({ method }) => method === "PATCH"
    ? Response.json({ error: "rename refused" }, { status: 409 }) : null });
  await h.settled();
  const view = hooks.renderHook(SessionItem, { ...h.row("root"), menuAt: { x: 10, y: 10 } });
  t.after(view.unmount);
  const find = (test) => [...elements(view.result)].find(test).props;
  find((node) => node.props.children === "sidebar.rename").onClick();
  view.flush();
  await find((node) => node.type === InlineRenameInput).onCommit("New title");
  h.flush();
  assert.ok(h.find((node) => node.props.children === "rename refused"));
});

test("inline rename keeps a single accessible field and commits or cancels exactly once", (t) => {
  assert.match(ssr(InlineRenameInput, { initial: "Original" }), /aria-label="Rename"[^>]*value="Original"/);
  mockHooks(t);
  for (const [key, expected] of [["Enter", ["Edited"]], ["Escape", ["cancel"]]]) {
    const outcomes = [];
    globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = noop;
    t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
    const view = hooks.renderHook(InlineRenameInput, { initial: "Original", onCommit: (name) => outcomes.push(name), onCancel: () => outcomes.push("cancel") });
    view.result.props.onChange({ target: { value: "Edited" } }); view.flush();
    view.result.props.onKeyDown({ key, isComposing: true, preventDefault: noop }); assert.deepEqual(outcomes, []);
    view.result.props.onKeyDown({ key, preventDefault: noop }); view.result.props.onBlur();
    assert.deepEqual(outcomes, expected);
    view.unmount();
  }
});

test("row selection handles Shift, respects ineligible rows, and doesn't navigate", (t) => {
  mockHooks(t);
  const toggles = [];
  const view = hooks.renderHook(SessionItem, { session: session("a"), isSelected: false, onClick: () => assert.fail("navigated"),
    onOpenInNewTab: () => assert.fail("opened another tab"), selection: { disabled: false, onToggle: (shift) => toggles.push(shift) } });
  t.after(view.unmount);
  const row = () => [...elements(view.result)].find((node) => node.props.className === "session-list-row").props;
  row().onClick({ shiftKey: false }); row().onClick({ shiftKey: true }); row().onDoubleClick();
  view.rerender({ session: session("a"), onClick: () => assert.fail("navigated"), selection: { disabled: true, onToggle: () => assert.fail("toggled disabled row") } });
  row().onClick({ shiftKey: true });
  assert.deepEqual(toggles, [false, true]);
});

test("archive selection exposes Restore and exits when its last family leaves; eligibility is reconciled", async (t) => {
  const options = { sessions: [session("a"), session("b")], list: { archivedSessionIds: { a: "2026-02-01", b: "2026-02-01" } } };
  const h = renderSidebar(t, options);
  await h.settled(); h.archive(); h.select("/p");
  assert.equal(h.action("sidebar.restore").disabled, true);
  h.label("sidebar.selectAllSessions").onChange(); h.flush();
  assert.equal(h.label("sidebar.selectAllSessions").checked, true);
  await h.poll({ runningSessionIds: ["b"] });
  assert.equal(h.row("b"), undefined, "running family no longer belongs in the archive");
  await h.poll({});
  assert.equal(h.row("a").selection.checked, true);
  assert.equal(h.row("b").selection.checked, false, "the restored eligibility doesn't restore a stale check");
  options.list = {};
  h.updateList(); await h.settled();
  assert.equal(h.label("sidebar.archivedCount:0"), undefined);
  assert.ok(h.label("sidebar.projects"));
});

test("Show in sidebar waits for the list, reveals children through their folded project, and scrolls once per nonce", async (t) => {
  const listing = Promise.withResolvers();
  const root = session("root", "/batch/project"), side = session("side", root.cwd, { relation: { kind: "side", parentSessionId: root.id } });
  const h = renderSidebar(t, { sessions: [root, side], props: { selectedCwd: "/p", pinnedCwds: ["/p"], revealRequest: { sessionId: "side", nonce: 1 } },
    storage: { "pi-web:workspace-expansion": "[]" },
    respond: ({ url }) => url === "/api/sessions" ? listing.promise.then((body) => Response.json(body)) : undefined });
  const list = { scrollTop: 999, clientHeight: 104 };
  h.find((node) => node.props.className === "sidebar-list-scroll scroll-fade-block").ref.current = list;
  assert.equal(h.row("root"), undefined);
  assert.equal(list.scrollTop, 999);
  listing.resolve({ sessions: [root, side], sessionListVersion: 1, pinnedSessionIds: [], projectOrder: ["/p", root.cwd], sidebarFolderGroups: [{ key: "/batch", root: "/batch" }] });
  await h.settled();
  assert.ok(h.row("root"));
  assert.equal(h.project(root.cwd)["data-expanded"], "true");
  assert.ok(list.scrollTop < 999);
  list.scrollTop = 500;
  h.rerender({ selectedSessionId: "root" });
  assert.equal(list.scrollTop, 500);
  h.rerender({ revealRequest: { sessionId: "side", nonce: 2 } });
  assert.ok(list.scrollTop < 500);
});

test("status-grouped reveal scrolls its existing row without opening the project group", async (t) => {
  const h = renderSidebar(t, { storage: { "pi-web:sidebar-grouping": "status" } });
  await h.settled();
  const scrolled = [];
  const list = { querySelector: (selector) => selector === '[data-family-id="root"]' ? { scrollIntoView: (opts) => scrolled.push(opts.block) } : null };
  h.find((node) => node.props.className === "sidebar-list-scroll scroll-fade-block").ref.current = list;
  h.rerender({ selectedSessionId: "root" }); assert.deepEqual(scrolled, []);
  h.rerender({ revealRequest: { sessionId: "root", nonce: 1 } });
  assert.deepEqual(scrolled, ["nearest"]);
  assert.equal(h.label("sidebar.projects"), undefined);
  h.rerender({ revealRequest: { sessionId: "root", nonce: 1 } }); assert.deepEqual(scrolled, ["nearest"]);
});

test("a pinned reveal unfolds only the pinned section and hides its duplicate dot there", async (t) => {
  const h = renderSidebar(t, { list: { pinnedSessionIds: ["root"] }, poll: { awaitingInputSessionIds: ["root"] } });
  await h.settled();
  assert.equal(h.row("root").isAwaiting, true);
  h.label("sidebar.pinned").onClick(); h.flush();
  const summary = () => [...elements(h.label("sidebar.pinned").children)].find((n) => n.type === SessionActivitySummary);
  assert.equal(summary().props.activity.awaiting, 1);
  h.rerender({ selectedSessionId: "root" });
  assert.equal(h.label("sidebar.pinned")["aria-expanded"], false);
  h.rerender({ revealRequest: { sessionId: "root", nonce: 1 } });
  assert.equal(h.label("sidebar.pinned")["aria-expanded"], true);
  assert.equal(summary(), undefined);
});

test("single-project reveal does not select an archived family until the archive is visible", async (t) => {
  const h = renderSidebar(t, { list: { archivedSessionIds: { root: "2026-02-01" } }, storage: { "pi-sidebar-single-project": "true" } });
  await h.settled();
  h.rerender({ revealRequest: { sessionId: "root", nonce: 1 } });
  assert.equal(h.row("root"), undefined);
  h.archive();
  assert.equal(h.row("root").isArchived, true);
});

test("single-project reveal adopts the requested family's cwd before scrolling", async (t) => {
  const cwd = [];
  const h = renderSidebar(t, { sessions: [session("a"), session("b", "/other")], storage: { "pi-sidebar-single-project": "true" },
    props: { onCwdChange: (value) => cwd.push(value) } });
  await h.settled();
  assert.equal(h.row("b"), undefined);
  h.rerender({ revealRequest: { sessionId: "b", nonce: 1 } });
  assert.equal(cwd.at(-1), "/other");
  assert.ok(h.row("b"));
});

test("bulk archive optimistically clears selected family pins and sends one PATCH", async (t) => {
  const patch = Promise.withResolvers();
  const options = { sessions: [session("a"), session("b")], list: { pinnedSessionIds: ["a"] }, respond: ({ method }) => method === "PATCH" ? patch.promise : undefined };
  const h = renderSidebar(t, options);
  await h.settled(); h.select("/p");
  h.label("sidebar.selectAllSessions").onChange(); h.flush();
  h.action("sidebar.archive").onClick(); h.flush();
  assert.deepEqual(h.requests.at(-1), { url: "/api/sessions", method: "PATCH", body: { ids: ["a", "b"], archived: true } });
  assert.equal(h.label("sidebar.pinned"), undefined);
  options.list = { archivedSessionIds: { a: "2026-02-01", b: "2026-02-01" } };
  patch.resolve(Response.json({})); await h.settled();
  assert.equal(h.find((node) => node.props.role === "toolbar"), undefined);
});

test("placeSidebarFilterMenu aligns right when room allows and clamps inside narrow sidebars", () => {
  assert.deepEqual(placeSidebarFilterMenu({ anchor: { right: 227, bottom: 33 }, width: 180, viewportWidth: 1280 }), { top: 37, left: 47 });
  assert.deepEqual(placeSidebarFilterMenu({ anchor: { right: 147, bottom: 33 }, width: 180, viewportWidth: 1280 }), { top: 37, left: 8 });
  assert.deepEqual(placeSidebarFilterMenu({ anchor: { right: 147, bottom: 33 }, width: 220, viewportWidth: 1280 }), { top: 37, left: 8 });
  assert.deepEqual(placeSidebarFilterMenu({ anchor: { right: 310, bottom: 33 }, width: 180, viewportWidth: 260 }), { top: 37, left: 72 });
});

test("sidebar filter menu portals to body, updates on resize, manages focus, and selection delete confirm clamps on a narrow sidebar", async (t) => {
  const h = renderSidebar(t, { sessions: [session("a"), session("b")] });
  await h.settled();
  h.portal.mock.resetCalls();
  h.label("sidebar.filterMenu").onClick({ detail: 1 }); h.flush();
  const filterPortal = h.portal.mock.calls.find(({ arguments: [children] }) => children?.props?.className?.includes("sidebar-filter-menu"));
  assert.ok(filterPortal);
  assert.equal(filterPortal.arguments[1], h.document.body);
  assert.equal(filterPortal.arguments[0].props.tabIndex, -1);

  // Attach mock DOM elements to the trigger and portaled menu refs and verify resize clamping + focus.
  let anchorRect = { right: 147, bottom: 33 };
  const focused = [];
  const firstItem = { focus: (opts) => focused.push(["item", opts]) };
  const filterWrapper = h.nodes((node) => node.props.className === "sidebar-filter")[0];
  const menuEl = {
    offsetWidth: 196,
    style: {},
    focus: (opts) => focused.push(["menu", opts]),
    querySelector: () => firstItem,
  };
  filterWrapper.ref.current = { getBoundingClientRect: () => anchorRect };
  filterPortal.arguments[0].ref.current = menuEl;
  h.window.dispatchEvent(new Event("resize"));
  assert.equal(menuEl.style.left, "8px");
  assert.equal(menuEl.style.top, "37px");
  assert.equal(menuEl.style.maxHeight, "calc(100dvh - 45px)");

  anchorRect = { right: 227, bottom: 33 };
  h.window.dispatchEvent(new Event("resize"));
  assert.equal(menuEl.style.left, "31px");

  // Reopen by keyboard vs pointer to check initial focus placement.
  h.label("sidebar.filterMenu").onClick({ detail: 1 }); h.flush();
  h.label("sidebar.filterMenu").onClick({ detail: 0 }); h.flush();
  assert.deepEqual(focused.at(-1), ["item", { preventScroll: true }]);
  h.label("sidebar.filterMenu").onClick({ detail: 1 }); h.flush();
  h.label("sidebar.filterMenu").onClick({ detail: 1 }); h.flush();
  assert.deepEqual(focused.at(-1), ["menu", { preventScroll: true }]);

  // Narrow sidebar selection bar: Delete sits left of 150px, so confirm must clamp left >= 8.
  h.select("/p");
  h.label("sidebar.selectAllSessions").onChange(); h.flush();
  h.action("sidebar.delete").onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 140, bottom: 18 }) } }); h.flush();
  const confirmSurface = h.find((node) => node.props.className === "project-context-menu menu-surface");
  assert.equal(confirmSurface.style.left, 8);
  assert.ok(confirmSurface.style.top >= 8);
});

test("show project toggle hides inline project labels in flat and pinned rows while keeping full project hints", async (t) => {
  const sessions = [
    session("pinned-1", "/work/alpha", { name: "Pinned talk" }),
    session("recent-1", "/work/beta", { name: "Recent talk" }),
  ];
  const h = renderSidebar(t, {
    sessions,
    list: { pinnedSessionIds: ["pinned-1"], projectNames: { "/work/beta": "Beta Renamed" } },
    storage: { "pi-web:sidebar-grouping": "time" },
  });
  await h.settled();

  // Default: inline project labels and hover/menu hints are both populated.
  assert.equal(h.row("pinned-1").projectLabel, "alpha");
  assert.equal(h.row("pinned-1").projectHint, "/work/alpha");
  assert.equal(h.row("recent-1").projectLabel, "Beta Renamed");
  assert.equal(h.row("recent-1").projectHint, "Beta Renamed (/work/beta)");

  // Toggle Show project off in the filter menu.
  h.label("sidebar.filterMenu").onClick({ detail: 1 }); h.flush();
  const showProjectItem = h.nodes((node) => node.props.role === "menuitemcheckbox")[1];
  assert.ok(showProjectItem);
  assert.equal(showProjectItem.props["aria-checked"], true);
  showProjectItem.props.onClick(); h.flush();

  assert.equal(h.storage.get("pi-web:sidebar-show-project"), "0");
  assert.equal(h.row("pinned-1").projectLabel, undefined);
  assert.equal(h.row("pinned-1").projectHint, "/work/alpha");
  assert.equal(h.row("recent-1").projectLabel, undefined);
  assert.equal(h.row("recent-1").projectHint, "Beta Renamed (/work/beta)");
});

test("project grouping without pinned sessions omits the show project toggle", async (t) => {
  const h = renderSidebar(t, { sessions: [session("only", "/work/alpha")] });
  await h.settled();
  h.label("sidebar.filterMenu").onClick({ detail: 1 }); h.flush();
  assert.equal(h.nodes((node) => node.props.role === "menuitemcheckbox").length, 1);
});

test("session row without inline projectLabel keeps projectHint in tooltip and context menu", (t) => {
  const previousDocument = globalThis.document;
  globalThis.document = { body: {} };
  t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  t.mock.method(portalBridge, "createPortal", (children) => children);
  const hiddenHtml = row({
    session: session("recent-1", "/work/beta", { name: "Recent talk" }),
    projectHint: "Beta Renamed (/work/beta)",
    projectLabel: undefined,
    menuAt: { x: 10, y: 10 },
  });
  assert.doesNotMatch(hiddenHtml, /session-row-project/);
  assert.ok(hiddenHtml.includes("Recent talk\nBeta Renamed (/work/beta)"));
  assert.match(hiddenHtml, /menu-surface-head[\s\S]*Beta Renamed \(\/work\/beta\)/);
});
