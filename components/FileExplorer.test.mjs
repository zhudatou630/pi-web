import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";
import * as hooks from "../hooks/__fixtures__/react-hook-shim.mjs";

const { FileExplorer, shownExplorerTarget, staleExplorerTree } = await jitiJsx.import("@/components/FileExplorer.tsx");
const file = new File(["a"], "a.txt");
const flushTasks = () => new Promise(setImmediate);
const root = "/project", directory = `${root}/src/deep`;
const treeMime = "application/x-pi-web-file-row";
function* nodes(node) {
  if (Array.isArray(node)) for (const child of node) yield* nodes(child);
  else if (React.isValidElement(node)) { yield node; yield* nodes(node.props.children); }
}
function event(path, types = ["Files"], items) {
  return {
    target: { closest: (selector) => path && selector === "[data-upload-directory]" ? { dataset: { uploadDirectory: path } } : null },
    dataTransfer: { types, items: items ?? [], files: items ? [] : [file] },
    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; },
  };
}
function explorer(t, { listMode = false, check = () => ({}), upload = () => [200, { uploaded: ["a.txt"] }] } = {}) {
  const clicks = [], mentions = [], busy = [], requests = [], uploads = [], listings = [], moves = [];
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
      return Response.json({ entries: [{ name: "src", isDir: true }, { name: "a.txt", isDir: false }] });
    }
    if (url.endsWith("?type=upload-check")) { requests.push(url); return Response.json(await check()); }
    moves.push([url, JSON.parse(opts.body)]);
    return Response.json({});
  });
  const props = {
    cwd: root, onOpenFile() {}, onOpenDirectory: listMode ? () => {} : undefined,
    onAtMentions: (...args) => mentions.push(args), onUploadBusyChange: (value) => busy.push(value),
  };
  const handle = { current: null };
  const view = hooks.renderHook((props) => FileExplorer.render(props, handle), props);
  t.after(() => { view.unmount(); delete globalThis.XMLHttpRequest; });
  const find = (predicate) => [...nodes(view.result)].find((node) => predicate(node.props));
  const input = () => find((props) => props.type === "file").props;
  const flush = async () => { await flushTasks(); view.flush(); };
  const act = (handler, e) => { view.result.props[handler](e); view.flush(); };
  const click = (label) => find((p) => p.children === label || p.title === label || p['aria-label'] === label).props.onClick();
  const ctx = () => find((p) => Boolean(p.treeCtx)).props.treeCtx;
  const pick = () => { input().ref.current = { click: () => clicks.push("picked") }; handle.current.openUploadPicker(); };
  return { view, props, mentions, busy, clicks, requests, uploads, listings, moves, flush, act, click, ctx, pick, input, find };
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
