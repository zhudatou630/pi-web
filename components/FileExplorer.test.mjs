import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

const { FileExplorer, firstShownFile, groupTreeRows, shownExplorerTarget, staleExplorerTree } = await jitiJsx.import("@/components/FileExplorer.tsx");
const file = new File(["a"], "a.txt");
const flushTasks = () => new Promise(setImmediate);
const root = "/project", directory = `${root}/src/deep`;
const treeMime = "application/x-pi-web-file-row";
function* nodes(node) {
  if (Array.isArray(node)) for (const child of node) yield* nodes(child);
  else if (React.isValidElement(node)) { yield node; yield* nodes(node.props.children); }
  else if (node?.containerInfo) yield* nodes(node.children); // Portaled file menu.
}
function event(path, types = ["Files"], items) {
  return {
    target: { closest: (selector) => path && selector === "[data-upload-directory]" ? { dataset: { uploadDirectory: path } } : null },
    dataTransfer: { types, items: items ?? [], files: items ? [] : [file] },
    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; },
  };
}
function explorer(t, { listMode = false, check = () => ({}), upload = () => [200, { uploaded: ["a.txt"] }], search = () => [],
  entries = [{ name: "src", isDir: true }, { name: "a.txt", isDir: false }] } = {}) {
  const clicks = [], mentions = [], busy = [], requests = [], uploads = [], listings = [], moves = [], opened = [];
  const network = { offline: false };
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", body: { nodeType: 1 } });
  for (const name of ["useState", "useRef", "useEffect", "useMemo", "useCallback"]) t.mock.method(React, name, hooks[name]);
  t.mock.method(React, "useContext", () => ({ t: (key) => key }));
  t.mock.method(React, "useImperativeHandle", (ref, create) => { ref.current = create(); });
  globalThis.XMLHttpRequest = class {
    upload = {};
    open(_method, url) { this.url = url; }
    async send(data) {
      uploads.push([this.url, data.getAll("paths")]);
      const [status, result] = await upload(this.url);
      Object.assign(this, { status, responseText: JSON.stringify(result) });
      this.onload();
    }
  };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.startsWith("/api/git/status")) return Response.json({ isGitRepository: false });
    if (url.endsWith("?type=list")) {
      listings.push(url);
      if (network.offline) throw new TypeError("Failed to fetch");
      return Response.json({ entries });
    }
    if (url.startsWith("/api/file-index")) return Response.json({ matches: await search(new URL(url, "http://x").searchParams.get("q")) });
    if (url.endsWith("?type=upload-check")) { requests.push(url); return Response.json(await check()); }
    moves.push([url, JSON.parse(opts.body)]);
    return Response.json({});
  });
  const props = {
    cwd: root, onOpenFile: (path) => opened.push(path), onOpenDirectory: listMode ? () => {} : undefined,
    onAtMentions: (...args) => mentions.push(args), onUploadBusyChange: (value) => busy.push(value),
  };
  const handle = { current: null };
  const view = hooks.renderHook((props) => FileExplorer.render(props, handle), props);
  t.after(() => { view.unmount(); delete globalThis.XMLHttpRequest; delete globalThis.window; delete globalThis.document; });
  const find = (predicate) => [...nodes(view.result)].find((node) => predicate(node.props));
  const input = () => find((props) => props.type === "file").props;
  const flush = async () => { await flushTasks(); view.flush(); };
  const act = (handler, e) => { view.result.props[handler](e); view.flush(); };
  const click = (label) => find((p) => p.children === label || p.title === label || p['aria-label'] === label).props.onClick();
  const ctx = () => find((p) => Boolean(p.treeCtx)).props.treeCtx;
  const pick = () => { input().ref.current = { click: () => clicks.push("picked") }; handle.current.openUploadPicker(); };
  return { view, props, handle, network, opened, mentions, busy, clicks, requests, uploads, listings, moves, flush, act, click, ctx, pick, input, find };
}

for (const [label, target, listMode] of [["nested folder", directory, false], ["root", null, false], ["list view", directory, true]]) {
  test(`drop in ${label} uses the drop target for preflight, upload, highlighting and mentions`, async (t) => {
    const f = explorer(t, { listMode });
    await f.flush();
    f.act("onDragOver", event(`${root}/stale`));
    const drop = event(target);
    f.act("onDrop", drop);
    await f.flush();
    const url = `/api/files${target ?? root}`;
    assert.ok(drop.prevented && drop.stopped);
    assert.deepEqual(f.requests, [`${url}?type=upload-check`]);
    assert.deepEqual(f.uploads, [[`${url}?type=upload&conflict=error`, ["a.txt"]]]);
    assert.deepEqual([...f.ctx().highlightedPaths], [`${target ?? root}/a.txt`]);
    assert.deepEqual([...f.ctx().expandedPaths], target && !listMode ? [directory, `${root}/src`] : []);
    assert.equal(f.listings.length, 2);
    f.click("files.addUploadedFile");
    assert.deepEqual(f.mentions, [[[target ? "src/deep/a.txt" : "a.txt"], root]]);
  });
}

for (const stage of ["preflight", "upload"]) for (const retry of ["skip", "overwrite"]) {
  test(`${stage} conflict preserves target during ${retry} and disables the picker`, async (t) => {
    const f = explorer(t, {
      check: () => stage === "preflight" ? { conflicts: [file.name] } : {},
      upload: (url) => url.endsWith("=error") ? [409, { conflicts: [file.name] }] : [200, { uploaded: [file.name] }],
    });
    f.pick();
    f.act("onDrop", event(directory));
    await f.flush();
    assert.equal(f.busy.at(-1), true);
    assert.equal(f.input().disabled, true);
    f.pick();
    assert.equal(f.clicks.length, 1);
    const blocked = event(directory);
    f.act("onDragOver", blocked);
    f.act("onDrop", blocked);
    assert.equal(blocked.dataTransfer.dropEffect, "none");
    assert.equal(f.requests.length, 1);
    f.click(retry === "skip" ? "files.skipExisting" : "files.replace");
    await f.flush();
    assert.deepEqual(f.uploads.at(-1), [`/api/files${directory}?type=upload&conflict=${retry}`, [file.name]]);
    assert.equal(f.input().disabled, false);
    assert.equal(f.busy.at(-1), false);
    f.pick();
    assert.equal(f.clicks.length, 2);
  });
}

for (const stage of ["preflight", "upload"]) test(`a late ${stage} response cannot leak into a new cwd`, async (t) => {
  const delayed = Promise.withResolvers();
  const f = explorer(t, stage === "preflight" ? { check: () => delayed.promise } : { upload: () => delayed.promise });
  f.act("onDrop", event(directory));
  await f.flush();
  f.view.rerender({ ...f.props, cwd: "/other" });
  delayed.resolve(stage === "preflight" ? { conflicts: [file.name] } : [200, { uploaded: [file.name] }]);
  await f.flush();
  assert.equal(f.find((p) => p.role === "alert"), undefined);
  assert.equal(f.find((p) => p.title === "files.addUploadedFile"), undefined);
  assert.equal(f.ctx().highlightedPaths.size, 0);
  assert.equal(f.listings.length, 2);
});

test("row descendants do not flicker a folder highlight; unrelated drags are ignored", async (t) => {
  const f = explorer(t);
  await f.flush();
  const internal = event(directory, ["text/plain"]);
  f.act("onDragOver", internal);
  f.act("onDrop", internal);
  assert.equal(internal.prevented, undefined);
  assert.equal(f.ctx().dropTargetPath, null);
  const drag = event(directory);
  for (const handler of ["onDragEnter", "onDragOver", "onDragEnter", "onDragLeave"]) f.act(handler, drag);
  assert.equal(f.ctx().dropTargetPath, directory);
  f.act("onDragLeave", drag);
  assert.equal(f.ctx().dropTargetPath, null);
  assert.deepEqual(f.requests, []);
});

test("folder drops highlight and mention its top-level directory", async (t) => {
  const f = explorer(t, { upload: () => [200, { uploaded: ["folder/a.txt"] }] });
  const batch = [{ name: "a.txt", isFile: true, file: (ready) => ready(file) }];
  f.act("onDrop", event(directory, ["Files"], [{ kind: "file", webkitGetAsEntry: () => ({
    isDirectory: true, name: "folder", createReader: () => ({ readEntries: (ready) => ready(batch.splice(0)) }),
  }) }]));
  await f.flush();
  assert.deepEqual(f.uploads[0][1], ["folder/a.txt"]);
  assert.deepEqual([...f.ctx().highlightedPaths], [`${directory}/folder`]);
  f.click("files.addUploadedFile");
  assert.deepEqual(f.mentions, [[["src/deep/folder/"], root]]);
});

test("tree drags move only this page's rows, using the drop directory", async (t) => {
  const f = explorer(t);
  await f.flush();
  const drop = event(directory, [treeMime]);
  drop.dataTransfer.getData = () => `${root}/a.txt`;
  f.act("onDragOver", drop);
  assert.equal(drop.dataTransfer.dropEffect, "move");
  f.act("onDrop", drop);
  assert.deepEqual(f.moves, []);
  const row = f.find((p) => p.node?.name === "a.txt");
  const view = hooks.renderHook(() => row.type.type(row.props));
  t.after(view.unmount);
  const drag = [...nodes(view.result)].find((node) => node.props.onDragStart).props;
  try {
    drag.onDragStart({ dataTransfer: { setData() {} }, target: { closest: () => null } });
    f.act("onDrop", drop);
    await f.flush();
    assert.deepEqual(f.moves, [[`/api/files${root}/a.txt?type=move`, { directory }]]);
    assert.deepEqual(f.requests, []);
  } finally { drag.onDragEnd(); }
});

test("small folders pass through; large folders pin expanded, active and revealed rows in their own groups", () => {
  const rows = Array.from({ length: 501 }, (_, i) => ({ fullPath: `/f${i}`, isDir: i === 150 }));
  const ctx = { expandedPaths: new Set(["/f150"]), activePath: "/f300", revealed: { path: "/f500" } };
  assert.equal(groupTreeRows(rows.slice(0, 300), ctx), null);
  const groups = groupTreeRows(rows, ctx);
  assert.deepEqual(groups.map((g) => g.rows.length), [100, 100, 100, 100, 100, 1]);
  assert.deepEqual(groups.flatMap((g) => g.rows), rows);
  assert.deepEqual(groups.map((g) => g.pinned), [false, true, false, true, false, true]);
});

test("offscreen groups keep their height and stay mounted during drag, menu and rename", async (t) => {
  const f = explorer(t, { entries: Array.from({ length: 301 }, (_, i) => ({ name: `f${i}`, isDir: false })) });
  await f.flush();
  const last = () => f.find((p) => p.count === 1);
  const panel = {};
  const element = { closest: (selector) => selector === ".panel-view-scroll" ? panel : null };
  let notify;
  globalThis.IntersectionObserver = class {
    constructor(callback, options) {
      assert.deepEqual(options, { root: panel, rootMargin: "800px 0px" });
      notify = (isIntersecting) => callback([{ isIntersecting }]);
    }
    observe(target) { assert.equal(target, element); }
    disconnect() {}
  };
  t.after(() => { delete globalThis.IntersectionObserver; });
  const group = hooks.renderHook(() => {
    const result = last().type(last().props);
    result.props.ref.current = element;
    return result;
  });
  t.after(group.unmount);
  assert.equal(group.result.props.style.height, 26);
  notify(true);
  group.flush();
  const row = group.result.props.children[0].props;
  assert.equal(row.node.name, "f300");
  group.result.props.onDragStart({ defaultPrevented: false });
  notify(false);
  group.flush();
  assert.ok(group.result.props.children);
  group.result.props.onDragEnd();
  group.flush();
  assert.equal(group.result.props.style.height, 26);
  row.treeCtx.onFileMenu(row.node, 0, 0);
  f.view.flush();
  assert.equal(last().props.pinned, true);
  f.click("files.rename");
  f.view.flush();
  assert.equal(last().props.pinned, true);
  f.click("files.cancel");
  f.view.flush();
  assert.equal(last().props.pinned, false);
});

test("online events while hidden refresh just once when the document becomes visible", async (t) => {
  const f = explorer(t);
  await f.flush();
  document.visibilityState = "hidden";
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("online"));
  f.view.flush();
  assert.equal(f.listings.length, 1);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  f.view.flush();
  document.dispatchEvent(new Event("visibilitychange"));
  f.view.flush();
  assert.equal(f.listings.length, 2);
});

test("online while the page is visible waits for the file panel to reopen, then refreshes once", async (t) => {
  const f = explorer(t);
  await f.flush();
  f.view.rerender({ ...f.props, active: false });
  fetch.mock.resetCalls();
  for (let i = 0; i < 2; i++) {
    window.dispatchEvent(new Event("online"));
    f.view.flush();
  }
  assert.equal(fetch.mock.callCount(), 0);
  f.view.rerender({ ...f.props, active: true });
  await f.flush();
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url.split("?")[0]), [
    `/api/files${root}`, "/api/git/status",
  ]);
});

test("a hidden tree defers project switches and refreshes, then loads the latest target once", () => {
  const a = { cwd: "/a", refreshKey: 1 }, b = { cwd: "/b", refreshKey: 2 }, c = { cwd: "/c", refreshKey: 3 };
  assert.equal(shownExplorerTarget(shownExplorerTarget(a, b, false), c, false), a);
  assert.equal(shownExplorerTarget(a, c, true), c);
  assert.equal(shownExplorerTarget(c, { ...c }, true), c);
  assert.equal(shownExplorerTarget(c, b, true), b);
});

test("a project switch keeps the old tree until the new listing arrives, except on error", () => {
  const a = { cwd: "/a", roots: [{}] };
  for (const loading of [false, true]) assert.equal(staleExplorerTree(a, "/b", loading, null), a);
  assert.equal(staleExplorerTree(a, "/b", false, "boom"), null);
  assert.equal(staleExplorerTree({ cwd: "/a", roots: [] }, "/b", true, null), null);
  assert.equal(staleExplorerTree(a, "/a", true, null), a);
  assert.equal(staleExplorerTree(a, "/a", false, null), null);
});

test("the first file shown skips folded folders", () => {
  const leaf = (fullPath) => ({ fullPath, isDir: false });
  const tree = [{ fullPath: "a", isDir: true, children: [] }, { fullPath: "b", isDir: true, children: [leaf("b/x")] }, leaf("c")];
  assert.equal(firstShownFile(tree)?.fullPath, "b/x");
  assert.equal(firstShownFile(tree, new Set(["b"]))?.fullPath, "b/x");
  assert.equal(firstShownFile(tree, new Set(["a"]))?.fullPath, "c");
  assert.equal(firstShownFile([]), undefined);
});

test("Enter in the search opens the first file of the typed query only", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = explorer(t, { search: (query) => query === "none" ? [] : [{ path: `src/${query}.ts`, isDir: false }, { path: `${query}.md`, isDir: false }] });
  f.handle.current.toggleSearch();
  f.view.flush();
  const input = () => f.find((props) => props.className === "file-search-input");
  const type = (value) => { input().props.onChange({ target: { value } }); f.view.flush(); };
  const press = (key, extra) => { input().props.onKeyDown({ key, preventDefault() {}, stopPropagation() {}, ...extra }); f.view.flush(); };
  const results = async () => { t.mock.timers.tick(150); await f.flush(); await f.flush(); };

  type("one");
  press("Enter");
  assert.deepEqual(f.opened, []);
  await results();
  assert.deepEqual(f.opened.splice(0), [`${root}/src/one.ts`]);
  press("Enter", { keyCode: 229 });
  assert.deepEqual(f.opened, []);
  press("Enter");
  assert.deepEqual(f.opened.splice(0), [`${root}/src/one.ts`]);

  // Typing on drops the wait; the shown results of the previous query never open.
  type("two");
  press("Enter");
  type("three");
  await results();
  assert.deepEqual(f.opened, []);
  type("none");
  press("Enter");
  await results();
  type("four");
  press("Enter");
  press("Escape");
  await results();
  assert.deepEqual(f.opened, []);
});

test("listings that failed offline load on `online`, and the error stays until then", async (t) => {
  const f = explorer(t);
  f.network.offline = true;
  await f.flush();
  f.view.rerender({ ...f.props, cwd: "/other" });
  await f.flush();
  const rootError = () => f.find((props) => props.children === "Failed to fetch");
  assert.ok(rootError());
  window.dispatchEvent(new Event("online"));
  f.view.flush();
  assert.ok(rootError(), "kept while retrying");
  await f.flush();
  assert.ok(rootError(), "kept when the retry fails");
  f.network.offline = false;
  window.dispatchEvent(new Event("online"));
  f.view.flush();
  await f.flush();
  assert.equal(rootError(), undefined);

  const row = f.find((props) => props.node?.name === "src");
  const treeCtx = (refreshToken) => ({ ...row.props.treeCtx, expandedPaths: new Set(["/other/src"]), refreshToken });
  f.network.offline = true;
  const folder = hooks.renderHook((props) => row.type.type(props), { ...row.props, treeCtx: treeCtx("1") });
  t.after(folder.unmount);
  const folderError = () => [...nodes(folder.result)].find((node) => node.props.title === "Failed to fetch");
  await flushTasks();
  folder.flush();
  assert.ok(folderError());
  f.network.offline = false;
  folder.rerender({ ...row.props, treeCtx: treeCtx("2") });
  assert.ok(folderError(), "kept while retrying");
  await flushTasks();
  folder.flush();
  assert.equal(folderError(), undefined);
  assert.ok([...nodes(folder.result)].some((node) => node.props.node?.name === "a.txt"));
});
